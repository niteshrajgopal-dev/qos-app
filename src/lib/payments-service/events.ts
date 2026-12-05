import { createHash } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import type { DbClient } from "@/db/client";
import {
  storefrontCheckoutPaymentAttempts,
  storefrontCheckoutProviderEvents,
} from "@/db/schema";
import { isPaymentsUuid, PAYMENTS_STATUSES, type PaymentsStatus } from "@/lib/payments-service/client";
import {
  PAYMENTS_MERCHANT_MAPPINGS,
  PaymentsServiceConfigError,
  readPaymentsMerchantRuntime,
  readPaymentsServiceApiConfig,
  type PaymentsMerchantKey,
} from "@/lib/payments-service/config";
import {
  parseEventSigningKeys,
  PaymentsEventSignatureError,
  verifyPaymentsEventSignature,
  type PaymentsEventHeaders,
} from "@/lib/payments-service/event-signature";
import {
  applyServiceStatus,
  lockServiceAttempt,
  PAYMENTS_EVENT_PROVIDER,
  PAYMENTS_EVENT_TYPE,
  PAYMENTS_SERVICE_OWNER,
} from "@/lib/payments-service/service-attempt";
import { withTenantContext } from "@/lib/tenant/context";
import type { EnvSource } from "@/lib/env";

export class PaymentsEventError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "PaymentsEventError";
    this.statusCode = statusCode;
  }
}

export type PaymentsEventResult =
  | { outcome: "applied"; status: string; ignored: boolean }
  | { outcome: "duplicate" }
  | { outcome: "queued" }
  | { outcome: "ignored"; reason: string };

type PaymentEventBody = {
  eventId: string;
  applicationId: string;
  merchantId: string;
  paymentId: string;
  status: PaymentsStatus;
  occurredAt: Date;
  amountMinor?: string;
  currency?: string;
  clientReference?: string;
};

const REQUIRED_FIELDS = [
  "event_id",
  "event_type",
  "event_version",
  "application_id",
  "merchant_id",
  "payment_id",
  "status",
  "occurred_at",
] as const;
const OPTIONAL_VERIFIED_FIELDS = ["amount_minor", "currency", "client_reference"] as const;

function parseEventBody(
  rawBody: Buffer,
  headerEventId: string,
): PaymentEventBody | { unsupported: string } {
  let data: unknown;
  try {
    data = JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw new PaymentsEventError("Payments event body is not valid JSON.", 400);
  }

  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new PaymentsEventError("Payments event body must be an object.", 400);
  }

  const body = data as Record<string, unknown>;
  if (body.event_id !== headerEventId) {
    throw new PaymentsEventError("Payments event_id does not match webhook-id.", 400);
  }

  if (body.event_type !== PAYMENTS_EVENT_TYPE || body.event_version !== "1") {
    return { unsupported: `${String(body.event_type)}@${String(body.event_version)}` };
  }

  const allowed = new Set<string>([...REQUIRED_FIELDS, ...OPTIONAL_VERIFIED_FIELDS]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new PaymentsEventError(`Unsupported Payments event field ${key}.`, 400);
    }
  }

  const occurredAt =
    typeof body.occurred_at === "string" ? new Date(body.occurred_at) : new Date(Number.NaN);
  if (
    !isPaymentsUuid(body.application_id) ||
    typeof body.merchant_id !== "string" ||
    !body.merchant_id ||
    !isPaymentsUuid(body.payment_id) ||
    typeof body.status !== "string" ||
    !(PAYMENTS_STATUSES as readonly string[]).includes(body.status) ||
    Number.isNaN(occurredAt.getTime())
  ) {
    throw new PaymentsEventError("Payments event body is invalid.", 400);
  }

  for (const key of OPTIONAL_VERIFIED_FIELDS) {
    if (key in body && typeof body[key] !== "string") {
      throw new PaymentsEventError("Payments event body is invalid.", 400);
    }
  }

  return {
    eventId: headerEventId,
    applicationId: body.application_id,
    merchantId: body.merchant_id,
    paymentId: body.payment_id,
    status: body.status as PaymentsStatus,
    occurredAt,
    amountMinor: body.amount_minor as string | undefined,
    currency: body.currency as string | undefined,
    clientReference: body.client_reference as string | undefined,
  };
}

async function resolveTenantId(db: DbClient, tenantPublicId: string) {
  const rows = await db.execute<{ id: string | null }>(
    sql`select qos.resolve_tenant_id_by_public_id(${tenantPublicId}) as id`,
  );
  return (rows as unknown as Array<{ id: string | null }>)[0]?.id ?? null;
}

/**
 * Receives one signed `payment.status_changed` delivery for a merchant's own
 * destination. Each merchant has its own endpoint and verifier, so a key for
 * one café can never authenticate an event for the other.
 */
export async function processPaymentsServiceEvent(
  db: DbClient,
  input: {
    merchantKey: PaymentsMerchantKey;
    rawBody: Buffer;
    headers: PaymentsEventHeaders;
    nowSeconds?: number;
  },
  source: EnvSource = process.env,
): Promise<PaymentsEventResult> {
  const mapping = PAYMENTS_MERCHANT_MAPPINGS[input.merchantKey];

  let keys: Buffer[];
  let applicationId: string;
  let eventMerchantId: string;
  try {
    keys = parseEventSigningKeys(source[mapping.env.eventSigningSecret]);
    applicationId = readPaymentsServiceApiConfig(source).applicationId;
    eventMerchantId = readPaymentsMerchantRuntime(input.merchantKey, source).eventMerchantId;
  } catch (error) {
    if (error instanceof PaymentsEventSignatureError || error instanceof PaymentsServiceConfigError) {
      throw new PaymentsEventError("Payments event receiver is not configured.", 503);
    }
    throw error;
  }

  let verified: { eventId: string };
  try {
    verified = verifyPaymentsEventSignature({
      rawBody: input.rawBody,
      headers: input.headers,
      keys,
      nowSeconds: input.nowSeconds,
    });
  } catch (error) {
    if (error instanceof PaymentsEventSignatureError) {
      throw new PaymentsEventError(error.message, 400);
    }
    throw error;
  }

  const parsed = parseEventBody(input.rawBody, verified.eventId);
  if ("unsupported" in parsed) {
    return { outcome: "ignored", reason: `unsupported_event:${parsed.unsupported}` };
  }

  if (parsed.applicationId !== applicationId || parsed.merchantId !== eventMerchantId) {
    throw new PaymentsEventError("Payments event does not belong to this destination.", 403);
  }

  const tenantId = await resolveTenantId(db, mapping.tenantPublicId);
  if (!tenantId) {
    throw new PaymentsEventError("Payments event tenant is not provisioned.", 503);
  }

  const bodySha256 = createHash("sha256").update(input.rawBody).digest("hex");

  return withTenantContext(db, tenantId, async (tx) => {
    const [inserted] = await tx
      .insert(storefrontCheckoutProviderEvents)
      .values({
        tenantId,
        provider: PAYMENTS_EVENT_PROVIDER,
        providerEventId: parsed.eventId,
        eventType: PAYMENTS_EVENT_TYPE,
        livemode: false,
        payloadSummary: {
          status: parsed.status,
          paymentId: parsed.paymentId,
          merchantId: parsed.merchantId,
          occurredAt: parsed.occurredAt.toISOString(),
        },
        processingStatus: "received",
        paymentsPaymentId: parsed.paymentId,
        paymentsMerchantKey: input.merchantKey,
        bodySha256,
        occurredAt: parsed.occurredAt,
      })
      .onConflictDoNothing({
        target: [
          storefrontCheckoutProviderEvents.provider,
          storefrontCheckoutProviderEvents.providerEventId,
        ],
      })
      .returning();

    let receipt = inserted;
    if (!receipt) {
      const [existing] = await tx
        .select()
        .from(storefrontCheckoutProviderEvents)
        .where(
          and(
            eq(storefrontCheckoutProviderEvents.tenantId, tenantId),
            eq(storefrontCheckoutProviderEvents.provider, PAYMENTS_EVENT_PROVIDER),
            eq(storefrontCheckoutProviderEvents.providerEventId, parsed.eventId),
          ),
        )
        .limit(1)
        .for("update");

      if (
        !existing ||
        existing.bodySha256 !== bodySha256 ||
        existing.paymentsMerchantKey !== input.merchantKey
      ) {
        throw new PaymentsEventError(
          "Payments event id was already received with a different body.",
          409,
        );
      }

      if (existing.processingStatus !== "received" || existing.paymentAttemptId) {
        return { outcome: "duplicate" as const };
      }

      receipt = existing;
    }

    const [match] = await tx
      .select({ id: storefrontCheckoutPaymentAttempts.id })
      .from(storefrontCheckoutPaymentAttempts)
      .where(
        and(
          eq(storefrontCheckoutPaymentAttempts.tenantId, tenantId),
          eq(storefrontCheckoutPaymentAttempts.processingOwner, PAYMENTS_SERVICE_OWNER),
          eq(storefrontCheckoutPaymentAttempts.paymentsMerchantKey, input.merchantKey),
          eq(storefrontCheckoutPaymentAttempts.paymentsPaymentId, parsed.paymentId),
        ),
      )
      .limit(1);

    if (!match) {
      return { outcome: "queued" as const };
    }

    const attempt = await lockServiceAttempt(tx, tenantId, match.id);
    if (!attempt) {
      return { outcome: "queued" as const };
    }

    const mismatch =
      (parsed.amountMinor !== undefined && parsed.amountMinor !== String(attempt.amountMinor)) ||
      (parsed.currency !== undefined && parsed.currency !== attempt.currency) ||
      (parsed.clientReference !== undefined &&
        parsed.clientReference !== attempt.businessPaymentKey);

    if (mismatch) {
      await tx
        .update(storefrontCheckoutProviderEvents)
        .set({
          paymentAttemptId: attempt.id,
          processingStatus: "rejected",
          rejectionReason: "Event amount, currency or reference does not match the attempt.",
          processedAt: new Date(),
        })
        .where(eq(storefrontCheckoutProviderEvents.id, receipt.id));
      await tx
        .update(storefrontCheckoutPaymentAttempts)
        .set({ needsReconciliation: true, updatedAt: new Date() })
        .where(eq(storefrontCheckoutPaymentAttempts.id, attempt.id));
      return { outcome: "ignored" as const, reason: "attempt_mismatch" };
    }

    const transition = await applyServiceStatus(tx, attempt, parsed.status, {
      kind: "event",
      eventId: parsed.eventId,
    });

    await tx
      .update(storefrontCheckoutProviderEvents)
      .set({
        paymentAttemptId: attempt.id,
        processingStatus: transition.ignored ? "ignored" : "processed",
        rejectionReason: transition.ignored ? "Stale or regressive Payments status." : null,
        processedAt: new Date(),
      })
      .where(eq(storefrontCheckoutProviderEvents.id, receipt.id));

    return {
      outcome: "applied" as const,
      status: transition.status,
      ignored: transition.ignored,
    };
  });
}
