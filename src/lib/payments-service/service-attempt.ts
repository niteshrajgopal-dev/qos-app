import { and, asc, eq, inArray, isNull } from "drizzle-orm";

import type { DbClient } from "@/db/client";
import {
  storefrontCheckoutPaymentAttempts,
  storefrontCheckoutProviderEvents,
} from "@/db/schema";
import type { CheckoutPaymentOutcomeStatus } from "@/lib/checkout/checkout-payment-outcome-contract";
import {
  createPaymentsServiceClient,
  findPaymentsIntentMismatch,
  isRedirectAllowed,
  formatAmountMinor,
  type PaymentsCallResult,
  type PaymentsIntent,
  type PaymentsServiceClient,
  type PaymentsStatus,
} from "@/lib/payments-service/client";
import {
  applyRefundReads,
  readServiceRefunds,
  type RefundRead,
} from "@/lib/payments-service/refund-sync";
import { readPaymentsServiceApiConfig } from "@/lib/payments-service/config";
import { pinnedServicePolicy } from "@/lib/payments-settings/routing";
import {
  isTerminalCheckoutStatus,
  mapPaymentsStatusToCheckoutStatus,
  resolveServiceTransition,
} from "@/lib/payments-service/state";
import { withTenantContext, type TenantDbExecutor } from "@/lib/tenant/context";

export const PAYMENTS_SERVICE_OWNER = "payments_service" as const;
export const LEGACY_QOS_OWNER = "legacy_qos" as const;
export const PAYMENTS_EVENT_PROVIDER = "payments_service" as const;
export const PAYMENTS_EVENT_TYPE = "payment.status_changed" as const;

type AttemptRow = typeof storefrontCheckoutPaymentAttempts.$inferSelect;

export type PaymentsServiceDeps = {
  paymentsClient?: PaymentsServiceClient;
};

export function resolvePaymentsClient(deps: PaymentsServiceDeps = {}) {
  return deps.paymentsClient ?? createPaymentsServiceClient(readPaymentsServiceApiConfig());
}

/**
 * The business key is the logical obligation sent to Payments as
 * client_reference. The idempotency key is derived from it so a retry after a
 * lost response replays the same reservation instead of creating a second one.
 */
export function buildServicePaymentKeys(
  tenantPublicId: string,
  paymentAttemptPublicId: string,
) {
  return {
    businessPaymentKey: `qos:${tenantPublicId}:${paymentAttemptPublicId}`,
    idempotencyKey: `qos.${tenantPublicId}.${paymentAttemptPublicId}.create`,
  };
}

export function buildLegacyBusinessPaymentKey(paymentAttemptPublicId: string) {
  return `qos-legacy:${paymentAttemptPublicId}`;
}

export type ServiceStatusSource =
  | { kind: "event"; eventId: string }
  | { kind: "create_response" }
  | { kind: "status_lookup" };

function sourceLabel(source: ServiceStatusSource) {
  switch (source.kind) {
    case "event":
      return { lastEventType: PAYMENTS_EVENT_TYPE, lastProviderEventId: source.eventId };
    case "create_response":
      return { lastEventType: "payments.create_response", lastProviderEventId: null };
    default:
      return { lastEventType: "payments.status_lookup", lastProviderEventId: null };
  }
}

const CAPTURED_RANK: Partial<Record<string, number>> = {
  succeeded: 1,
  partially_refunded: 2,
  refunded: 3,
};

/** Within the captured family a refund status is never replaced by an older one. */
export function laterPaymentsStatus(current: string | null, proposed: PaymentsStatus) {
  const currentRank = current ? CAPTURED_RANK[current] : undefined;
  const proposedRank = CAPTURED_RANK[proposed];
  if (currentRank !== undefined && proposedRank !== undefined && proposedRank < currentRank) {
    return current;
  }

  return proposed;
}

export async function lockServiceAttempt(
  tx: TenantDbExecutor,
  tenantId: string,
  attemptId: string,
) {
  const [attempt] = await tx
    .select()
    .from(storefrontCheckoutPaymentAttempts)
    .where(
      and(
        eq(storefrontCheckoutPaymentAttempts.tenantId, tenantId),
        eq(storefrontCheckoutPaymentAttempts.id, attemptId),
        eq(storefrontCheckoutPaymentAttempts.processingOwner, PAYMENTS_SERVICE_OWNER),
      ),
    )
    .limit(1)
    .for("update");

  return attempt ?? null;
}

/**
 * Applies one verified Payments status to a locked service attempt. Callers
 * must hold the row lock so concurrent events and lookups serialise.
 */
export async function applyServiceStatus(
  tx: TenantDbExecutor,
  attempt: AttemptRow,
  paymentsStatus: PaymentsStatus,
  source: ServiceStatusSource,
) {
  const proposed = mapPaymentsStatusToCheckoutStatus(paymentsStatus);
  const transition = resolveServiceTransition(
    attempt.status as CheckoutPaymentOutcomeStatus,
    proposed,
  );
  // A stale or regressive status that needs no reconciliation leaves the
  // attempt untouched, so its stamps keep pointing at the event that settled it.
  if (transition.ignored && !transition.flagReconciliation) {
    return transition;
  }

  const now = new Date();
  const label = sourceLabel(source);

  await tx
    .update(storefrontCheckoutPaymentAttempts)
    .set({
      status: transition.status,
      paymentsStatus: transition.ignored
        ? attempt.paymentsStatus
        : laterPaymentsStatus(attempt.paymentsStatus, paymentsStatus),
      needsReconciliation: attempt.needsReconciliation || transition.flagReconciliation,
      reconciledAt:
        isTerminalCheckoutStatus(transition.status) && !attempt.reconciledAt
          ? now
          : attempt.reconciledAt,
      lastProviderEventId: label.lastProviderEventId ?? attempt.lastProviderEventId,
      updatedAt: now,
    })
    .where(
      and(
        eq(storefrontCheckoutPaymentAttempts.tenantId, attempt.tenantId),
        eq(storefrontCheckoutPaymentAttempts.id, attempt.id),
      ),
    );

  return transition;
}

/**
 * Links signed events that arrived before QOS stored the Payments ID. They
 * stay `received` until an authenticated Payments read confirms the payment.
 */
async function linkUnmatchedEvents(
  tx: TenantDbExecutor,
  attempt: AttemptRow,
  merchantKey: string,
) {
  if (!attempt.paymentsPaymentId) {
    return 0;
  }

  const linked = await tx
    .update(storefrontCheckoutProviderEvents)
    .set({ paymentAttemptId: attempt.id })
    .where(
      and(
        eq(storefrontCheckoutProviderEvents.tenantId, attempt.tenantId),
        eq(storefrontCheckoutProviderEvents.provider, PAYMENTS_EVENT_PROVIDER),
        eq(storefrontCheckoutProviderEvents.paymentsPaymentId, attempt.paymentsPaymentId),
        eq(storefrontCheckoutProviderEvents.paymentsMerchantKey, merchantKey),
        eq(storefrontCheckoutProviderEvents.processingStatus, "received"),
        isNull(storefrontCheckoutProviderEvents.paymentAttemptId),
      ),
    )
    .returning({ id: storefrontCheckoutProviderEvents.id });

  return linked.length;
}

export type VerifiedReadResult =
  | {
      outcome: "applied";
      status: CheckoutPaymentOutcomeStatus;
      ignored: boolean;
      refundsReversed: number;
    }
  | { outcome: "mismatch"; reason: string }
  | { outcome: "unverified"; reason: string };

/**
 * Signed events carry status only. Before any status change QOS reads the
 * payment from Payments with its own token and requires the exact amount
 * (decimal minor-unit string), AED, merchant and business key of the attempt.
 * The read is authoritative, so its status is applied, and every signed event
 * linked to the attempt and still `received` is closed exactly once here. On a
 * mismatch nothing is fulfilled: the events are rejected with the reason and
 * the attempt is left flagged for reconciliation.
 *
 * The same read refreshes the attempt's Payments refunds, so a refund that
 * Payments later reports as failed releases its amount exactly once.
 */
export async function applyVerifiedPaymentRead(
  db: DbClient,
  tenantId: string,
  attemptId: string,
  deps: PaymentsServiceDeps = {},
): Promise<VerifiedReadResult> {
  const attempt = await withTenantContext(db, tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(storefrontCheckoutPaymentAttempts)
      .where(
        and(
          eq(storefrontCheckoutPaymentAttempts.tenantId, tenantId),
          eq(storefrontCheckoutPaymentAttempts.id, attemptId),
          eq(storefrontCheckoutPaymentAttempts.processingOwner, PAYMENTS_SERVICE_OWNER),
        ),
      )
      .limit(1);
    if (row?.paymentRouteId && !await pinnedServicePolicy(tx, row)) return null;
    return row ?? null;
  });

  if (!attempt?.paymentsPaymentId) {
    return { outcome: "unverified", reason: "not_correlated" };
  }

  let client: PaymentsServiceClient;
  try {
    client = resolvePaymentsClient(deps);
  } catch {
    return { outcome: "unverified", reason: "client_unavailable" };
  }

  let read: PaymentsCallResult<PaymentsIntent>;
  try {
    read = await client.getPaymentIntent(attempt.paymentsPaymentId);
  } catch {
    read = { kind: "unknown", reason: "client_error" };
  }
  if (read.kind !== "ok") {
    return { outcome: "unverified", reason: read.reason };
  }

  const intent = read.value;
  let mismatch: string | null = attempt.currency !== "AED" ? "currency_mismatch"
    : intent.id !== attempt.paymentsPaymentId ? "payment_id_mismatch"
    : findPaymentsIntentMismatch(intent, expectedIntent(attempt));
  let refundReads: RefundRead[] = [];
  if (!mismatch) {
    const refunds = await readServiceRefunds(
      db,
      { tenantId, id: attempt.id, paymentsPaymentId: attempt.paymentsPaymentId },
      client,
    );
    if (refunds.kind === "unverified") {
      return { outcome: "unverified", reason: refunds.reason };
    }
    if (refunds.kind === "mismatch") {
      mismatch = refunds.reason;
    } else {
      refundReads = refunds.reads;
    }
  }

  return withTenantContext(db, tenantId, async (tx) => {
    const locked = await lockServiceAttempt(tx, tenantId, attemptId);
    if (!locked) {
      return { outcome: "unverified" as const, reason: "attempt_missing" };
    }

    const pendingEvents = await tx
      .select({
        id: storefrontCheckoutProviderEvents.id,
        providerEventId: storefrontCheckoutProviderEvents.providerEventId,
      })
      .from(storefrontCheckoutProviderEvents)
      .where(
        and(
          eq(storefrontCheckoutProviderEvents.tenantId, tenantId),
          eq(storefrontCheckoutProviderEvents.provider, PAYMENTS_EVENT_PROVIDER),
          eq(storefrontCheckoutProviderEvents.paymentAttemptId, attemptId),
          eq(storefrontCheckoutProviderEvents.processingStatus, "received"),
        ),
      )
      .orderBy(
        asc(storefrontCheckoutProviderEvents.occurredAt),
        asc(storefrontCheckoutProviderEvents.receivedAt),
      )
      .for("update");
    const eventIds = pendingEvents.map((event) => event.id);
    const now = new Date();

    if (mismatch) {
      if (eventIds.length) {
        await tx
          .update(storefrontCheckoutProviderEvents)
          .set({
            processingStatus: "rejected",
            rejectionReason:
              mismatch === "refund_mismatch"
                ? "Payments refund read refund_mismatch: a refund does not match the QOS refund."
                : `Payments read ${mismatch}: expected ${locked.amountMinor} ${locked.currency}, got ${intent.amountMinor} ${intent.currency}.`,
            processedAt: now,
          })
          .where(inArray(storefrontCheckoutProviderEvents.id, eventIds));
      }
      await tx
        .update(storefrontCheckoutPaymentAttempts)
        .set({ needsReconciliation: true, updatedAt: now })
        .where(eq(storefrontCheckoutPaymentAttempts.id, locked.id));
      return { outcome: "mismatch" as const, reason: mismatch };
    }

    const lastEvent = pendingEvents.at(-1);
    const transition = await applyServiceStatus(
      tx,
      locked,
      intent.status,
      lastEvent ? { kind: "event", eventId: lastEvent.providerEventId } : { kind: "status_lookup" },
    );

    const { reversed } = await applyRefundReads(tx, tenantId, refundReads);
    const ignored = transition.ignored && reversed === 0;
    if (reversed > 0 && CAPTURED_RANK[intent.status] !== undefined) {
      // A reversed refund legitimately moves the captured status back, e.g.
      // refunded to partially_refunded; otherwise laterPaymentsStatus holds.
      await tx
        .update(storefrontCheckoutPaymentAttempts)
        .set({ paymentsStatus: intent.status, updatedAt: now })
        .where(eq(storefrontCheckoutPaymentAttempts.id, locked.id));
    }

    if (eventIds.length) {
      await tx
        .update(storefrontCheckoutProviderEvents)
        .set({
          processingStatus: ignored ? "ignored" : "processed",
          rejectionReason: ignored ? "Stale or regressive Payments status." : null,
          processedAt: now,
        })
        .where(inArray(storefrontCheckoutProviderEvents.id, eventIds));
    }

    return {
      outcome: "applied" as const,
      status: transition.status,
      ignored,
      refundsReversed: reversed,
    };
  });
}

export type ServiceSubmissionResult =
  | { kind: "handoff"; status: CheckoutPaymentOutcomeStatus; redirectUrl: string | null }
  | { kind: "rejected"; reason: string }
  | { kind: "unknown"; reason: string };

async function recordCorrelation(
  db: DbClient,
  attempt: AttemptRow,
  intent: PaymentsIntent,
) {
  return withTenantContext(db, attempt.tenantId, async (tx) => {
    const locked = await lockServiceAttempt(tx, attempt.tenantId, attempt.id);
    if (!locked) {
      throw new Error("Payments-service attempt disappeared during correlation.");
    }

    if (locked.paymentsPaymentId && locked.paymentsPaymentId !== intent.id) {
      await tx
        .update(storefrontCheckoutPaymentAttempts)
        .set({ needsReconciliation: true, status: "unknown", updatedAt: new Date() })
        .where(eq(storefrontCheckoutPaymentAttempts.id, locked.id));
      return { kind: "unknown" as const, reason: "payment_id_mismatch" };
    }

    // Only the first create response carries the hosted URL; a replay returns
    // next_action null and must not erase a URL an earlier response stored.
    const storedHandoff = locked.handoffSnapshot as { kind?: string } | null;
    const handoffSnapshot = intent.redirectUrl
      ? { kind: "hosted_checkout_url", url: intent.redirectUrl }
      : storedHandoff?.kind === "hosted_checkout_url"
        ? storedHandoff
        : { kind: "awaiting_provider_status" };

    const now = new Date();
    await tx
      .update(storefrontCheckoutPaymentAttempts)
      .set({
        paymentsPaymentId: intent.id,
        paymentsCorrelatedAt: locked.paymentsCorrelatedAt ?? now,
        handoffSnapshot,
        updatedAt: now,
      })
      .where(eq(storefrontCheckoutPaymentAttempts.id, locked.id));

    const correlated = { ...locked, paymentsPaymentId: intent.id };
    // A create response can only move the attempt forward to a non-terminal
    // status; success, failure and cancellation wait for a verified read.
    const terminal = isTerminalCheckoutStatus(mapPaymentsStatusToCheckoutStatus(intent.status));
    const status = terminal
      ? (locked.status as CheckoutPaymentOutcomeStatus)
      : (await applyServiceStatus(tx, correlated, intent.status, { kind: "create_response" })).status;
    const linkedEvents = await linkUnmatchedEvents(
      tx,
      correlated,
      locked.paymentsMerchantKey!,
    );

    return {
      kind: "handoff" as const,
      status,
      redirectUrl: intent.redirectUrl,
      needsVerifiedRead: terminal || linkedEvents > 0,
    };
  });
}

/** Correlates, then settles early signed events or a terminal create status through a verified read. */
async function correlateAndSettle(
  db: DbClient,
  attempt: AttemptRow,
  intent: PaymentsIntent,
  deps: PaymentsServiceDeps,
): Promise<ServiceSubmissionResult> {
  // The shared API allowlist may contain other providers. V1 publications
  // permit only the Stripe sandbox host, even after a rollback or replay.
  if (attempt.paymentRouteId && intent.redirectUrl && !isRedirectAllowed(intent.redirectUrl, ["checkout.stripe.com"])) {
    await markUnlinkedCreate(db, attempt, { status: "unknown" });
    return { kind: "unknown", reason: "redirect_mismatch" };
  }
  const correlated = await recordCorrelation(db, attempt, intent);
  if (correlated.kind !== "handoff" || !correlated.needsVerifiedRead) {
    return correlated.kind === "handoff"
      ? { kind: "handoff", status: correlated.status, redirectUrl: correlated.redirectUrl }
      : correlated;
  }

  const settled = await applyVerifiedPaymentRead(db, attempt.tenantId, attempt.id, deps);
  return {
    kind: "handoff",
    status: settled.outcome === "applied" ? settled.status : correlated.status,
    redirectUrl: correlated.redirectUrl,
  };
}

// An overlapping return may already have replayed this create and linked
// the payment. A late failure is only definitive while it is still unlinked.
async function markUnlinkedCreate(
  db: DbClient,
  attempt: AttemptRow,
  values: Partial<typeof storefrontCheckoutPaymentAttempts.$inferInsert>,
) {
  const [updated] = await withTenantContext(db, attempt.tenantId, (tx) =>
    tx
      .update(storefrontCheckoutPaymentAttempts)
      .set({ ...values, updatedAt: new Date() })
      .where(
        and(
          eq(storefrontCheckoutPaymentAttempts.tenantId, attempt.tenantId),
          eq(storefrontCheckoutPaymentAttempts.id, attempt.id),
          eq(storefrontCheckoutPaymentAttempts.status, "pending"),
          isNull(storefrontCheckoutPaymentAttempts.paymentsPaymentId),
        ),
      )
      .returning({ id: storefrontCheckoutPaymentAttempts.id }),
  );
  return Boolean(updated);
}

function expectedIntent(attempt: AttemptRow) {
  return {
    merchantReference: attempt.paymentsMerchantReference!,
    amountMinor: formatAmountMinor(attempt.amountMinor),
    currency: "AED" as const,
    clientReference: attempt.businessPaymentKey!,
  };
}

async function callCreate(
  db: DbClient,
  attempt: AttemptRow,
  client: PaymentsServiceClient,
): Promise<PaymentsCallResult<PaymentsIntent>> {
  if (attempt.currency !== "AED") {
    return { kind: "rejected", reason: "unsupported_currency" };
  }

  const pinned = attempt.paymentRouteId
    ? await withTenantContext(db, attempt.tenantId, tx => pinnedServicePolicy(tx, attempt))
    : null;
  if (attempt.paymentRouteId && !pinned) return { kind: "unknown", reason: "route_mismatch" };
  return client.createPaymentIntent({
    ...(pinned?.expectedPublication && { expectedPublication: pinned.expectedPublication }),
    ...expectedIntent(attempt),
    idempotencyKey: attempt.paymentsIdempotencyKey!,
  });
}

/**
 * Sends a persisted service attempt to Payments. The owner, business key and
 * idempotency key are already committed, so a crash here leaves an attempt
 * that recovery can replay with the same key.
 */
export async function submitServiceAttempt(
  db: DbClient,
  attempt: AttemptRow,
  deps: PaymentsServiceDeps = {},
): Promise<ServiceSubmissionResult> {
  let client: PaymentsServiceClient | null = null;
  try {
    client = resolvePaymentsClient(deps);
  } catch {
    client = null;
  }

  let result: PaymentsCallResult<PaymentsIntent>;
  if (!client) {
    result = { kind: "rejected", reason: "client_unavailable" };
  } else {
    try {
      result = await callCreate(db, attempt, client);
    } catch {
      result = { kind: "unknown", reason: "client_error" };
    }
  }

  if (result.kind === "ok") {
    try {
      return await correlateAndSettle(db, attempt, result.value, deps);
    } catch {
      await markUnlinkedCreate(db, attempt, { status: "unknown", needsReconciliation: true });
      return { kind: "unknown", reason: "correlation_failed" };
    }
  }

  if (result.kind === "rejected") {
    const rejected = await markUnlinkedCreate(db, attempt, {
      status: "failed",
      reconciledAt: new Date(),
      handoffSnapshot: { kind: "not_created", reason: result.reason },
    });
    return rejected
      ? { kind: "rejected", reason: result.reason }
      : { kind: "unknown", reason: "concurrent_recovery" };
  }

  await markUnlinkedCreate(db, attempt, {
    status: "unknown",
    handoffSnapshot: { kind: "unconfirmed", reason: result.reason },
  });
  return { kind: "unknown", reason: result.reason };
}

/**
 * Bounded read-time reconciliation for refreshes and deep links while the
 * signed event is pending. Without a Payments ID it replays the original
 * create with the same idempotency key; with one it asks Payments for the
 * merchant-scoped status. Neither path can create a second charge.
 */
export async function reconcileServiceAttempt(
  db: DbClient,
  attempt: AttemptRow,
  deps: PaymentsServiceDeps = {},
) {
  const status = attempt.status as CheckoutPaymentOutcomeStatus;
  if (isTerminalCheckoutStatus(status) && !attempt.needsReconciliation) {
    return;
  }

  let client: PaymentsServiceClient;
  try {
    client = resolvePaymentsClient(deps);
  } catch {
    return;
  }

  if (!attempt.paymentsPaymentId) {
    if (status !== "unknown" && status !== "pending") {
      return;
    }

    const replay = await callCreate(db, attempt, client);
    if (replay.kind === "ok") {
      try {
        await correlateAndSettle(db, attempt, replay.value, deps);
      } catch {
        // The next read retries the same idempotent replay.
      }
    }
    return;
  }

  await applyVerifiedPaymentRead(db, attempt.tenantId, attempt.id, deps);
}
