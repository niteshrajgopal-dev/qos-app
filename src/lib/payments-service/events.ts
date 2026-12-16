import { createHash } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import type { DbClient } from "@/db/client";
import {
  storefrontCheckoutPaymentAttempts,
  storefrontCheckoutProviderEvents,
  storefrontPaymentMerchants,
} from "@/db/schema";
import { isPaymentsUuid, PAYMENTS_STATUSES, type PaymentsStatus } from "@/lib/payments-service/client";
import {
  findMerchantKeyByEventMerchantId,
  PAYMENTS_EVENT_SIGNING_SECRET_ENV,
  PAYMENTS_MERCHANT_MAPPINGS,
  PaymentsServiceConfigError,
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
  applyVerifiedPaymentRead,
  PAYMENTS_EVENT_PROVIDER,
  PAYMENTS_EVENT_TYPE,
  PAYMENTS_SERVICE_OWNER,
  type PaymentsServiceDeps,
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
  | { outcome: "applied"; status: string; ignored: boolean; refundsReversed: number }
  | { outcome: "mismatch"; reason: string }
  | { outcome: "duplicate" }
  | { outcome: "ignored"; reason: string };

type PaymentEventBody = {
  eventId: string;
  applicationId: string;
  merchantId: string;
  paymentId: string;
  status: PaymentsStatus;
  occurredAt: Date;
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

function parseEventBody(
  rawBody: Buffer,
  headerEventId: string,
  expectedApplicationId: string,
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

  // The application is checked before any business field is read.
  if (body.application_id !== expectedApplicationId) {
    throw new PaymentsEventError("Payments event is for a different application.", 403);
  }

  if (body.event_type !== PAYMENTS_EVENT_TYPE || body.event_version !== "1") {
    return { unsupported: `${String(body.event_type)}@${String(body.event_version)}` };
  }

  const allowed = new Set<string>(REQUIRED_FIELDS);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new PaymentsEventError(`Unsupported Payments event field ${key}.`, 400);
    }
  }

  const occurredAt =
    typeof body.occurred_at === "string" ? new Date(body.occurred_at) : new Date(Number.NaN);
  if (
    !isPaymentsUuid(body.application_id) ||
    !isPaymentsUuid(body.merchant_id) ||
    !isPaymentsUuid(body.payment_id) ||
    typeof body.status !== "string" ||
    !(PAYMENTS_STATUSES as readonly string[]).includes(body.status) ||
    Number.isNaN(occurredAt.getTime())
  ) {
    throw new PaymentsEventError("Payments event body is invalid.", 400);
  }

  return {
    eventId: headerEventId,
    applicationId: body.application_id,
    merchantId: body.merchant_id,
    paymentId: body.payment_id,
    status: body.status as PaymentsStatus,
    occurredAt,
  };
}

async function resolveTenantId(db: DbClient, tenantPublicId: string) {
  const rows = await db.execute<{ id: string | null }>(
    sql`select qos.resolve_tenant_id_by_public_id(${tenantPublicId}) as id`,
  );
  return (rows as unknown as Array<{ id: string | null }>)[0]?.id ?? null;
}

async function resolveEventDestination(db: DbClient, parsed: PaymentEventBody, source: EnvSource) {
  const [configured] = await db.execute<{ tenant_id: string; merchant_key: string }>(
    sql`select * from qos.resolve_payment_merchant(${parsed.applicationId}::uuid, ${parsed.merchantId}::uuid)`,
  );
  if (configured) {
    return { tenantId: configured.tenant_id, merchantKey: configured.merchant_key };
  }

  // The environment remains authoritative only for stores that have never
  // adopted the directory. A changed env UUID cannot add a second inbox.
  let merchantKey: PaymentsMerchantKey | null;
  try {
    merchantKey = findMerchantKeyByEventMerchantId(parsed.merchantId, source);
  } catch (error) {
    if (error instanceof PaymentsServiceConfigError) {
      throw new PaymentsEventError("Payments event receiver is not configured.", 503);
    }
    throw error;
  }
  if (!merchantKey) {
    throw new PaymentsEventError("Payments event merchant is not mapped to a QOS store.", 403);
  }
  const mapping = PAYMENTS_MERCHANT_MAPPINGS[merchantKey];

  const tenantId = await resolveTenantId(db, mapping.tenantPublicId);
  if (!tenantId) {
    throw new PaymentsEventError("Payments event tenant is not provisioned.", 503);
  }

  const adopted = await withTenantContext(db, tenantId, async tx =>
    tx.select({ merchantId: storefrontPaymentMerchants.merchantId }).from(storefrontPaymentMerchants)
      .where(and(eq(storefrontPaymentMerchants.tenantId, tenantId),
        eq(storefrontPaymentMerchants.merchantKey, mapping.key))).limit(1),
  );
  if (adopted.length) throw new PaymentsEventError("Payments event merchant is not mapped to a QOS store.", 403);
  return { tenantId, merchantKey };
}

/**
 * Receives one signed `payment.status_changed` delivery at the single QOS
 * Payments inbox. Order matters: the signature over the exact bytes, then the
 * QOS application ID, then the strict body, and only then the signed
 * merchant_id selects the store. An unmapped merchant is refused before
 * anything is recorded, so it can never fulfil an attempt. A valid event for a
 * payment QOS has not linked yet is saved and answered with 503 for redelivery.
 */
export async function processPaymentsServiceEvent(
  db: DbClient,
  input: {
    rawBody: Buffer;
    headers: PaymentsEventHeaders;
    nowSeconds?: number;
  },
  source: EnvSource = process.env,
  deps: PaymentsServiceDeps = {},
): Promise<PaymentsEventResult> {
  let keys: Buffer[];
  let applicationId: string;
  try {
    keys = parseEventSigningKeys(source[PAYMENTS_EVENT_SIGNING_SECRET_ENV]);
    applicationId = readPaymentsServiceApiConfig(source).applicationId;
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
      throw new PaymentsEventError(error.message, 401);
    }
    throw error;
  }

  const parsed = parseEventBody(input.rawBody, verified.eventId, applicationId);
  if ("unsupported" in parsed) {
    return { outcome: "ignored", reason: `unsupported_event:${parsed.unsupported}` };
  }

  const { tenantId, merchantKey } = await resolveEventDestination(db, parsed, source);
  const bodySha256 = createHash("sha256").update(input.rawBody).digest("hex");

  const receipt = await withTenantContext(db, tenantId, async (tx) => {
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
        paymentsMerchantKey: merchantKey,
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

    if (!inserted) {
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
        existing.paymentsMerchantKey !== merchantKey
      ) {
        throw new PaymentsEventError(
          "Payments event id was already received with a different body.",
          409,
        );
      }

      if (existing.processingStatus !== "received") {
        return { kind: "duplicate" as const };
      }
    }

    const [match] = await tx
      .select({ id: storefrontCheckoutPaymentAttempts.id })
      .from(storefrontCheckoutPaymentAttempts)
      .where(
        and(
          eq(storefrontCheckoutPaymentAttempts.tenantId, tenantId),
          eq(storefrontCheckoutPaymentAttempts.processingOwner, PAYMENTS_SERVICE_OWNER),
          eq(storefrontCheckoutPaymentAttempts.paymentsMerchantKey, merchantKey),
          eq(storefrontCheckoutPaymentAttempts.paymentsPaymentId, parsed.paymentId),
        ),
      )
      .limit(1);

    if (!match) {
      return { kind: "awaiting_link" as const };
    }

    await tx
      .update(storefrontCheckoutProviderEvents)
      .set({ paymentAttemptId: match.id })
      .where(
        and(
          eq(storefrontCheckoutProviderEvents.tenantId, tenantId),
          eq(storefrontCheckoutProviderEvents.provider, PAYMENTS_EVENT_PROVIDER),
          eq(storefrontCheckoutProviderEvents.providerEventId, parsed.eventId),
        ),
      );

    return { kind: "verify" as const, attemptId: match.id };
  });

  if (receipt.kind === "duplicate") {
    return { outcome: "duplicate" };
  }
  if (receipt.kind === "awaiting_link") {
    // The receipt is committed. Payments acknowledges only 200/202, so a 503
    // makes its worker redeliver until QOS has linked the payment ID.
    throw new PaymentsEventError("Payments event is saved; its payment is not linked to a QOS attempt yet.", 503);
  }

  const settled = await applyVerifiedPaymentRead(db, tenantId, receipt.attemptId, deps);
  if (settled.outcome === "unverified") {
    // The event stays recorded and unapplied; Payments redelivers on 503.
    throw new PaymentsEventError("Payment could not be confirmed with Payments yet.", 503);
  }
  if (settled.outcome === "mismatch") {
    return { outcome: "mismatch", reason: settled.reason };
  }

  return {
    outcome: "applied",
    status: settled.status,
    ignored: settled.ignored,
    refundsReversed: settled.refundsReversed,
  };
}
