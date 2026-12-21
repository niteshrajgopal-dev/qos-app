import { createHash, randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import Stripe from "stripe";

import type { DbClient } from "@/db/client";
import {
  locations,
  storefrontCheckoutPaymentAttempts,
  storefrontCheckoutPaymentRefunds,
  storefrontCustomerBaskets,
  tenants,
} from "@/db/schema";
import {
  assertStripeSecretKeyIsSandboxOnly,
  readCheckoutPaymentConfig,
} from "@/lib/checkout/payment-config";
import { formatAmountMinor, type PaymentsCallResult } from "@/lib/payments-service/client";
import { pinnedServicePolicy } from "@/lib/payments-settings/routing";
import { findMerchantMappingByTenant } from "@/lib/payments-service/config";
import {
  LEGACY_QOS_OWNER,
  PAYMENTS_SERVICE_OWNER,
  resolvePaymentsClient,
  type PaymentsServiceDeps,
} from "@/lib/payments-service/service-attempt";
import type { ActiveStaffMembership } from "@/lib/staff/auth";
import { assertReadableBranch, loadBranchContext } from "@/lib/staff/branch-context";
import { withTenantContext, type TenantDbExecutor } from "@/lib/tenant/context";

type RefundRow = typeof storefrontCheckoutPaymentRefunds.$inferSelect;
type RefundStatus = RefundRow["status"];

export class CheckoutRefundError extends Error {
  readonly statusCode: number;
  readonly field?: string;

  constructor(message: string, statusCode = 400, field?: string) {
    super(message);
    this.name = "CheckoutRefundError";
    this.statusCode = statusCode;
    this.field = field;
  }
}

export type CheckoutRefundResponse = {
  refundPublicId: string;
  paymentAttemptPublicId: string;
  processingOwner: "legacy_qos" | "payments_service";
  amountMinor: number;
  currency: "AED";
  status: RefundStatus;
  isTest: true;
};

type RefundSubmission = PaymentsCallResult<{ reference: string; status: RefundStatus }>;

/** Refunds a legacy QOS Stripe Checkout payment with QOS's own sandbox key. */
export type LegacyStripeRefunder = (input: {
  providerReference: string;
  amountMinor: number;
  idempotencyKey: string;
}) => Promise<RefundSubmission>;

export type CheckoutRefundDeps = PaymentsServiceDeps & {
  legacyStripeRefunder?: LegacyStripeRefunder;
};

const FORBIDDEN_FIELDS = ["currency", "provider", "processingOwner", "paymentId"] as const;
const RESUBMITTABLE = new Set<RefundStatus>(["pending", "unknown", "not_submitted"]);
const NOT_COUNTED = new Set<RefundStatus>(["failed", "not_submitted"]);
// A crashed submitter can be replaced with the same provider idempotency key.
// Keep the reservation in PostgreSQL so retries on other replicas see it.
const REFUND_SUBMISSION_WINDOW_MS = 120_000;

export const defaultLegacyStripeRefunder: LegacyStripeRefunder = async (input) => {
  const config = readCheckoutPaymentConfig();
  if (!config.stripeSecretKey) {
    return { kind: "rejected", reason: "stripe_not_configured" };
  }
  assertStripeSecretKeyIsSandboxOnly(config.stripeSecretKey);

  const stripe = new Stripe(config.stripeSecretKey, {
    apiVersion: config.stripeApiVersion as Stripe.LatestApiVersion,
  });

  let paymentIntentId: string | undefined;
  try {
    const session = await stripe.checkout.sessions.retrieve(input.providerReference);
    if (session.livemode) {
      return { kind: "rejected", reason: "live_mode" };
    }
    paymentIntentId =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id;
  } catch {
    return { kind: "rejected", reason: "session_lookup_failed" };
  }

  if (!paymentIntentId) {
    return { kind: "rejected", reason: "no_payment_intent" };
  }

  try {
    const refund = await stripe.refunds.create(
      { payment_intent: paymentIntentId, amount: input.amountMinor },
      { idempotencyKey: input.idempotencyKey },
    );
    const status: RefundStatus =
      refund.status === "succeeded"
        ? "succeeded"
        : refund.status === "failed" || refund.status === "canceled"
          ? "failed"
          : "submitted";
    return { kind: "ok", value: { reference: refund.id, status } };
  } catch {
    return { kind: "unknown", reason: "stripe_refund_unconfirmed" };
  }
};

function hashRefundRequest(paymentAttemptPublicId: string, amountMinor: number) {
  return createHash("sha256").update(`${paymentAttemptPublicId}:${amountMinor}`).digest("hex");
}

function toResponse(refund: RefundRow, paymentAttemptPublicId: string): CheckoutRefundResponse {
  return {
    refundPublicId: refund.publicId,
    paymentAttemptPublicId,
    processingOwner: refund.processingOwner,
    amountMinor: refund.amountMinor,
    currency: "AED",
    status: refund.status,
    isTest: true,
  };
}

async function loadTenantPublicId(tx: TenantDbExecutor, tenantId: string) {
  const [tenant] = await tx
    .select({ publicId: tenants.publicId })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  return tenant?.publicId ?? null;
}

async function remainingRefundable(
  tx: TenantDbExecutor,
  attempt: typeof storefrontCheckoutPaymentAttempts.$inferSelect,
  excludeRefundId?: string,
) {
  const refunds = await tx
    .select()
    .from(storefrontCheckoutPaymentRefunds)
    .where(
      and(
        eq(storefrontCheckoutPaymentRefunds.tenantId, attempt.tenantId),
        eq(storefrontCheckoutPaymentRefunds.paymentAttemptId, attempt.id),
      ),
    );

  const committed = refunds
    .filter((refund) => refund.id !== excludeRefundId && !NOT_COUNTED.has(refund.status))
    .reduce((sum, refund) => sum + refund.amountMinor, 0);

  return attempt.amountMinor - committed;
}

function parseRefundBody(body: Record<string, unknown>) {
  for (const field of FORBIDDEN_FIELDS) {
    if (field in body && body[field] !== undefined) {
      throw new CheckoutRefundError(
        `${field} is server-authoritative and must not be supplied by the client.`,
        400,
        field,
      );
    }
  }

  if (
    typeof body.operationId !== "string" ||
    !/^[A-Za-z0-9._:-]{8,120}$/.test(body.operationId.trim())
  ) {
    throw new CheckoutRefundError(
      "operationId must be 8-120 letters, digits, dot, underscore, colon or hyphen.",
      400,
      "operationId",
    );
  }

  if (
    body.amountMinor !== undefined &&
    (!Number.isSafeInteger(body.amountMinor) || (body.amountMinor as number) <= 0)
  ) {
    throw new CheckoutRefundError("amountMinor must be a positive integer.", 400, "amountMinor");
  }

  return {
    operationId: body.operationId.trim(),
    amountMinor: body.amountMinor as number | undefined,
  };
}

/**
 * Refunds a succeeded payment through the owner recorded on the attempt:
 * legacy QOS Stripe attempts with QOS's sandbox key, Payments-service attempts
 * through Payments. The pilot flag is not consulted, so turning a pilot off
 * never moves an existing payment's refund to a different processor.
 */
export async function requestCheckoutPaymentRefund(
  db: DbClient,
  input: {
    tenantId: string;
    actorSubject: string;
    paymentAttemptPublicId: string;
    body: Record<string, unknown>;
  },
  deps: CheckoutRefundDeps = {},
): Promise<CheckoutRefundResponse> {
  const request = parseRefundBody(input.body);

  const prepared = await withTenantContext(db, input.tenantId, async (tx) => {
    const [attempt] = await tx
      .select()
      .from(storefrontCheckoutPaymentAttempts)
      .where(
        and(
          eq(storefrontCheckoutPaymentAttempts.tenantId, input.tenantId),
          eq(storefrontCheckoutPaymentAttempts.publicId, input.paymentAttemptPublicId.trim()),
        ),
      )
      .limit(1)
      .for("update");

    if (!attempt) {
      throw new CheckoutRefundError("Payment attempt not found.", 404);
    }

    const tenantPublicId = await loadTenantPublicId(tx, input.tenantId);
    const amountMinor = request.amountMinor ?? attempt.amountMinor;
    if (attempt.processingOwner === PAYMENTS_SERVICE_OWNER && attempt.paymentRouteId) {
      const policy = await pinnedServicePolicy(tx, attempt);
      if (!policy) throw new CheckoutRefundError("Payment route is unavailable.", 503);
      if (!policy.refunds || (amountMinor < attempt.amountMinor && !policy.partialRefunds)) {
        throw new CheckoutRefundError("This payment does not support the requested refund.", 409);
      }
    } else if (attempt.processingOwner === PAYMENTS_SERVICE_OWNER) {
      const mapping = tenantPublicId ? findMerchantMappingByTenant(tenantPublicId) : null;
      if (!mapping || mapping.key !== attempt.paymentsMerchantKey) {
        throw new CheckoutRefundError("Payment attempt not found.", 404);
      }
    }

    const requestHash = hashRefundRequest(attempt.publicId, amountMinor);

    const [existing] = await tx
      .select()
      .from(storefrontCheckoutPaymentRefunds)
      .where(
        and(
          eq(storefrontCheckoutPaymentRefunds.tenantId, input.tenantId),
          eq(storefrontCheckoutPaymentRefunds.operationId, request.operationId),
        ),
      )
      .limit(1)
      .for("update");

    if (existing) {
      if (existing.requestHash !== requestHash || existing.paymentAttemptId !== attempt.id) {
        throw new CheckoutRefundError(
          "operationId was already used with a different refund request.",
          409,
          "operationId",
        );
      }

      const inFlight = existing.status === "pending" &&
        Date.now() - existing.updatedAt.getTime() < REFUND_SUBMISSION_WINDOW_MS;
      if (!RESUBMITTABLE.has(existing.status) || inFlight) {
        return { attempt, refund: existing, tenantPublicId, submit: false };
      }

      if (existing.status === "not_submitted") {
        if ((await remainingRefundable(tx, attempt, existing.id)) < existing.amountMinor) {
          throw new CheckoutRefundError("Refund exceeds the remaining paid amount.", 409, "amountMinor");
        }
      }

      // Reserve the amount again before releasing the attempt lock. A retry
      // of a previously unconfirmed request cannot release that reservation.
      const [reserved] = await tx
        .update(storefrontCheckoutPaymentRefunds)
        .set({ status: "pending", updatedAt: new Date() })
        .where(and(
          eq(storefrontCheckoutPaymentRefunds.tenantId, input.tenantId),
          eq(storefrontCheckoutPaymentRefunds.id, existing.id),
        ))
        .returning();
      return {
        attempt, refund: reserved, tenantPublicId, submit: true,
        previouslyUnconfirmed: existing.status !== "not_submitted",
      };
    }

    if (attempt.status !== "succeeded") {
      throw new CheckoutRefundError("Only succeeded payments can be refunded.", 409);
    }

    if (attempt.providerMode !== "sandbox") {
      throw new CheckoutRefundError("Labelled fixture payments cannot be refunded.", 409);
    }

    if (attempt.needsReconciliation) {
      throw new CheckoutRefundError(
        "This payment must be reconciled before it can be refunded.",
        409,
      );
    }

    if (attempt.processingOwner === PAYMENTS_SERVICE_OWNER && !attempt.paymentsPaymentId) {
      throw new CheckoutRefundError("This payment is not yet correlated with Payments.", 409);
    }

    if ((await remainingRefundable(tx, attempt)) < amountMinor) {
      throw new CheckoutRefundError("Refund exceeds the remaining paid amount.", 409, "amountMinor");
    }

    const [refund] = await tx
      .insert(storefrontCheckoutPaymentRefunds)
      .values({
        tenantId: input.tenantId,
        paymentAttemptId: attempt.id,
        publicId: `prf_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        processingOwner: attempt.processingOwner,
        operationId: request.operationId,
        requestHash,
        amountMinor,
        currency: "AED",
        status: "pending",
        updatedAt: new Date(),
        requestedBySubject: input.actorSubject,
      })
      .returning();

    return { attempt, refund, tenantPublicId, submit: true, previouslyUnconfirmed: false };
  });

  const { attempt, refund, tenantPublicId } = prepared;
  if (!prepared.submit) {
    return toResponse(refund, attempt.publicId);
  }

  let submission: RefundSubmission;
  if (refund.processingOwner === LEGACY_QOS_OWNER) {
    const refunder = deps.legacyStripeRefunder ?? defaultLegacyStripeRefunder;
    submission = attempt.providerReference
      ? await refunder({
          providerReference: attempt.providerReference,
          amountMinor: refund.amountMinor,
          idempotencyKey: `qos-refund:${input.tenantId}:${refund.publicId}`,
        })
      : { kind: "rejected", reason: "no_provider_reference" };
  } else {
    let client;
    try {
      client = resolvePaymentsClient(deps);
    } catch {
      client = null;
    }
    const result = client
      ? await client.createRefund({
          paymentId: attempt.paymentsPaymentId!,
          amountMinor: formatAmountMinor(refund.amountMinor),
          currency: "AED",
          clientReference: `qos:${tenantPublicId}:${refund.publicId}`,
          idempotencyKey: `qos.${tenantPublicId}.${refund.publicId}.refund`,
        })
      : ({ kind: "rejected", reason: "client_unavailable" } as const);

    submission =
      result.kind === "ok"
        ? {
            kind: "ok",
            value: {
              reference: result.value.id,
              status:
                result.value.status === "succeeded"
                  ? "succeeded"
                  : result.value.status === "failed"
                    ? "failed"
                    : result.value.status === "unknown"
                      ? "unknown"
                      : "submitted",
            },
          }
        : result;
  }

  const update =
    submission.kind === "ok"
      ? {
          status: submission.value.status,
          providerRefundReference: submission.value.reference,
          failureReason: null,
        }
      : {
          status: (submission.kind === "rejected" && !prepared.previouslyUnconfirmed
            ? "not_submitted" : "unknown") as RefundStatus,
          failureReason: submission.reason,
        };

  const updated = await withTenantContext(db, input.tenantId, async (tx) => {
    const row = and(
      eq(storefrontCheckoutPaymentRefunds.tenantId, input.tenantId),
      eq(storefrontCheckoutPaymentRefunds.id, refund.id),
    );
    // Only the current submitter can record an uncertain result. A verified
    // response for the same key can still settle an earlier timeout.
    const writable = submission.kind === "ok" && submission.value.status !== "unknown"
      ? inArray(storefrontCheckoutPaymentRefunds.status, ["pending", "unknown"])
      : and(
          eq(storefrontCheckoutPaymentRefunds.status, "pending"),
          eq(storefrontCheckoutPaymentRefunds.updatedAt, refund.updatedAt),
        );
    const [saved] = await tx
      .update(storefrontCheckoutPaymentRefunds)
      .set({ ...update, updatedAt: new Date() })
      .where(and(row, writable))
      .returning();
    if (saved) return saved;
    const [current] = await tx.select().from(storefrontCheckoutPaymentRefunds).where(row).limit(1);
    return current;
  });

  return toResponse(updated, attempt.publicId);
}

export type StaffPaymentAttemptSummary = {
  paymentAttemptPublicId: string;
  status: string;
  processingOwner: "legacy_qos" | "payments_service";
  amountMinor: number;
  currency: string;
  needsReconciliation: boolean;
  refunds: Array<Omit<CheckoutRefundResponse, "paymentAttemptPublicId" | "isTest">>;
};

/** Confirms the attempt exists in this tenant and the membership may work its branch. */
export async function assertStaffPaymentAttemptBranch(
  db: DbClient,
  tenantId: string,
  paymentAttemptPublicId: string,
  membership: ActiveStaffMembership,
): Promise<void> {
  const locationPublicId = await withTenantContext(db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ locationPublicId: locations.publicId })
      .from(storefrontCheckoutPaymentAttempts)
      .innerJoin(
        storefrontCustomerBaskets,
        and(
          eq(storefrontCustomerBaskets.tenantId, storefrontCheckoutPaymentAttempts.tenantId),
          eq(storefrontCustomerBaskets.id, storefrontCheckoutPaymentAttempts.basketId),
        ),
      )
      .innerJoin(
        locations,
        and(
          eq(locations.tenantId, storefrontCustomerBaskets.tenantId),
          eq(locations.id, storefrontCustomerBaskets.locationId),
        ),
      )
      .where(
        and(
          eq(storefrontCheckoutPaymentAttempts.tenantId, tenantId),
          eq(storefrontCheckoutPaymentAttempts.publicId, paymentAttemptPublicId.trim()),
        ),
      )
      .limit(1);

    if (!row) {
      throw new CheckoutRefundError("Payment attempt not found.", 404);
    }

    return row.locationPublicId;
  });

  const context = await loadBranchContext(db, tenantId, membership);
  assertReadableBranch(locationPublicId, context);
}

export async function getStaffPaymentAttemptSummary(
  db: DbClient,
  tenantId: string,
  paymentAttemptPublicId: string,
  membership: ActiveStaffMembership,
): Promise<StaffPaymentAttemptSummary> {
  await assertStaffPaymentAttemptBranch(db, tenantId, paymentAttemptPublicId, membership);

  return withTenantContext(db, tenantId, async (tx) => {
    const [attempt] = await tx
      .select()
      .from(storefrontCheckoutPaymentAttempts)
      .where(
        and(
          eq(storefrontCheckoutPaymentAttempts.tenantId, tenantId),
          eq(storefrontCheckoutPaymentAttempts.publicId, paymentAttemptPublicId.trim()),
        ),
      )
      .limit(1);

    if (!attempt) {
      throw new CheckoutRefundError("Payment attempt not found.", 404);
    }

    const refunds = await tx
      .select()
      .from(storefrontCheckoutPaymentRefunds)
      .where(
        and(
          eq(storefrontCheckoutPaymentRefunds.tenantId, tenantId),
          eq(storefrontCheckoutPaymentRefunds.paymentAttemptId, attempt.id),
        ),
      );

    return {
      paymentAttemptPublicId: attempt.publicId,
      status: attempt.status,
      processingOwner: attempt.processingOwner,
      amountMinor: attempt.amountMinor,
      currency: attempt.currency,
      needsReconciliation: attempt.needsReconciliation,
      refunds: refunds.map((refund) => ({
        refundPublicId: refund.publicId,
        processingOwner: refund.processingOwner,
        amountMinor: refund.amountMinor,
        currency: "AED" as const,
        status: refund.status,
      })),
    };
  });
}
