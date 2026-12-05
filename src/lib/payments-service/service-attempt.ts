import { and, asc, eq, isNull } from "drizzle-orm";

import type { DbClient } from "@/db/client";
import {
  storefrontCheckoutPaymentAttempts,
  storefrontCheckoutProviderEvents,
} from "@/db/schema";
import type { CheckoutPaymentOutcomeStatus } from "@/lib/checkout/checkout-payment-outcome-contract";
import {
  createPaymentsServiceClient,
  formatAmountMinor,
  type PaymentsCallResult,
  type PaymentsIntent,
  type PaymentsServiceClient,
  type PaymentsStatus,
} from "@/lib/payments-service/client";
import {
  readPaymentsServiceApiConfig,
  type PaymentsMerchantKey,
} from "@/lib/payments-service/config";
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
 * Applies signed events that arrived before QOS stored the Payments ID, in
 * the order Payments says they occurred.
 */
async function applyUnmatchedEvents(
  tx: TenantDbExecutor,
  attempt: AttemptRow,
  merchantKey: PaymentsMerchantKey,
) {
  if (!attempt.paymentsPaymentId) {
    return;
  }

  const pending = await tx
    .select()
    .from(storefrontCheckoutProviderEvents)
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
    .orderBy(
      asc(storefrontCheckoutProviderEvents.occurredAt),
      asc(storefrontCheckoutProviderEvents.receivedAt),
    );

  for (const event of pending) {
    const current = await lockServiceAttempt(tx, attempt.tenantId, attempt.id);
    if (!current) {
      return;
    }

    const status = (event.payloadSummary as { status?: PaymentsStatus }).status;
    if (!status) {
      continue;
    }

    const transition = await applyServiceStatus(tx, current, status, {
      kind: "event",
      eventId: event.providerEventId,
    });

    await tx
      .update(storefrontCheckoutProviderEvents)
      .set({
        paymentAttemptId: attempt.id,
        processingStatus: transition.ignored ? "ignored" : "processed",
        rejectionReason: transition.ignored ? "Stale or regressive Payments status." : null,
        processedAt: new Date(),
      })
      .where(eq(storefrontCheckoutProviderEvents.id, event.id));
  }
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
    const transition = await applyServiceStatus(tx, correlated, intent.status, {
      kind: "create_response",
    });
    await applyUnmatchedEvents(
      tx,
      { ...correlated, status: transition.status },
      locked.paymentsMerchantKey as PaymentsMerchantKey,
    );

    const [final] = await tx
      .select({ status: storefrontCheckoutPaymentAttempts.status })
      .from(storefrontCheckoutPaymentAttempts)
      .where(eq(storefrontCheckoutPaymentAttempts.id, locked.id))
      .limit(1);

    return {
      kind: "handoff" as const,
      status: final!.status as CheckoutPaymentOutcomeStatus,
      redirectUrl: intent.redirectUrl,
    };
  });
}

async function markAttempt(
  db: DbClient,
  attempt: AttemptRow,
  values: Partial<typeof storefrontCheckoutPaymentAttempts.$inferInsert>,
) {
  await withTenantContext(db, attempt.tenantId, async (tx) => {
    await tx
      .update(storefrontCheckoutPaymentAttempts)
      .set({ ...values, updatedAt: new Date() })
      .where(
        and(
          eq(storefrontCheckoutPaymentAttempts.tenantId, attempt.tenantId),
          eq(storefrontCheckoutPaymentAttempts.id, attempt.id),
        ),
      );
  });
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
  attempt: AttemptRow,
  client: PaymentsServiceClient,
): Promise<PaymentsCallResult<PaymentsIntent>> {
  if (attempt.currency !== "AED") {
    return { kind: "rejected", reason: "unsupported_currency" };
  }

  return client.createPaymentIntent({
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
      result = await callCreate(attempt, client);
    } catch {
      result = { kind: "unknown", reason: "client_error" };
    }
  }

  if (result.kind === "ok") {
    try {
      return await recordCorrelation(db, attempt, result.value);
    } catch {
      await markAttempt(db, attempt, { status: "unknown", needsReconciliation: true });
      return { kind: "unknown", reason: "correlation_failed" };
    }
  }

  if (result.kind === "rejected") {
    await markAttempt(db, attempt, {
      status: "failed",
      reconciledAt: new Date(),
      handoffSnapshot: { kind: "not_created", reason: result.reason },
    });
    return { kind: "rejected", reason: result.reason };
  }

  await markAttempt(db, attempt, {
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

    const replay = await callCreate(attempt, client);
    if (replay.kind === "ok") {
      try {
        await recordCorrelation(db, attempt, replay.value);
      } catch {
        // The next read retries the same idempotent replay.
      }
    }
    return;
  }

  const lookup = await client.getPaymentIntent(attempt.paymentsPaymentId, expectedIntent(attempt));
  if (lookup.kind !== "ok") {
    return;
  }

  await withTenantContext(db, attempt.tenantId, async (tx) => {
    const locked = await lockServiceAttempt(tx, attempt.tenantId, attempt.id);
    if (!locked) {
      return;
    }

    await applyServiceStatus(tx, locked, lookup.value.status, { kind: "status_lookup" });
  });
}
