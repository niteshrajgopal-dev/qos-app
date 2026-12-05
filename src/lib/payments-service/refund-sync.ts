import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";

import type { DbClient } from "@/db/client";
import { storefrontCheckoutPaymentRefunds } from "@/db/schema";
import {
  formatAmountMinor,
  refundMatches,
  type PaymentsRefund,
  type PaymentsServiceClient,
} from "@/lib/payments-service/client";
import { withTenantContext, type TenantDbExecutor } from "@/lib/tenant/context";

type RefundStatus = (typeof storefrontCheckoutPaymentRefunds.$inferSelect)["status"];

const OPEN_STATUSES: RefundStatus[] = ["pending", "submitted", "unknown"];
const REFRESHED_STATUSES: RefundStatus[] = [...OPEN_STATUSES, "succeeded"];

export const REFUND_REVERSAL_REASON = "Payments reported this refund failed after it had succeeded.";

export type RefundRead = { refundId: string; read: PaymentsRefund };

export type RefundReadResult =
  | { kind: "ok"; reads: RefundRead[] }
  | { kind: "unverified"; reason: string }
  | { kind: "mismatch"; reason: "refund_mismatch" };

/**
 * Reads every Payments refund of the attempt that is still open or that QOS
 * recorded as succeeded, because Payments may later report a succeeded refund
 * as failed. Failed and never-submitted refunds are final in QOS.
 */
export async function readServiceRefunds(
  db: DbClient,
  attempt: { tenantId: string; id: string; paymentsPaymentId: string },
  client: PaymentsServiceClient,
): Promise<RefundReadResult> {
  const rows = await withTenantContext(db, attempt.tenantId, (tx) =>
    tx
      .select()
      .from(storefrontCheckoutPaymentRefunds)
      .where(
        and(
          eq(storefrontCheckoutPaymentRefunds.tenantId, attempt.tenantId),
          eq(storefrontCheckoutPaymentRefunds.paymentAttemptId, attempt.id),
          eq(storefrontCheckoutPaymentRefunds.processingOwner, "payments_service"),
          isNotNull(storefrontCheckoutPaymentRefunds.providerRefundReference),
          inArray(storefrontCheckoutPaymentRefunds.status, REFRESHED_STATUSES),
        ),
      ),
  );

  const reads: RefundRead[] = [];
  for (const row of rows) {
    let result;
    try {
      result = await client.getRefund(row.providerRefundReference!);
    } catch {
      result = { kind: "unknown" as const, reason: "client_error" };
    }
    if (result.kind !== "ok") {
      return { kind: "unverified", reason: `refund_read_${result.reason}` };
    }
    if (
      !refundMatches(result.value, {
        paymentId: attempt.paymentsPaymentId,
        amountMinor: formatAmountMinor(row.amountMinor),
        currency: "AED",
      })
    ) {
      return { kind: "mismatch", reason: "refund_mismatch" };
    }
    reads.push({ refundId: row.id, read: result.value });
  }

  return { kind: "ok", reads };
}

/**
 * Applies refund reads under the attempt lock. Each update is conditional on
 * the stored status, so a correction from succeeded to failed happens at most
 * once however many events or reads report it, and the refunded amount is
 * released back to the refundable balance exactly once.
 */
export async function applyRefundReads(
  tx: TenantDbExecutor,
  tenantId: string,
  reads: RefundRead[],
) {
  let reversed = 0;
  const now = new Date();

  for (const { refundId, read } of reads) {
    const row = and(
      eq(storefrontCheckoutPaymentRefunds.tenantId, tenantId),
      eq(storefrontCheckoutPaymentRefunds.id, refundId),
    );

    if (read.status === "failed") {
      const corrected = await tx
        .update(storefrontCheckoutPaymentRefunds)
        .set({ status: "failed", failureReason: REFUND_REVERSAL_REASON, reversedAt: now, updatedAt: now })
        .where(
          and(
            row,
            eq(storefrontCheckoutPaymentRefunds.status, "succeeded"),
            isNull(storefrontCheckoutPaymentRefunds.reversedAt),
          ),
        )
        .returning({ id: storefrontCheckoutPaymentRefunds.id });
      reversed += corrected.length;

      await tx
        .update(storefrontCheckoutPaymentRefunds)
        .set({ status: "failed", failureReason: "payments_refund_failed", updatedAt: now })
        .where(and(row, inArray(storefrontCheckoutPaymentRefunds.status, OPEN_STATUSES)));
      continue;
    }

    const status: RefundStatus =
      read.status === "succeeded" ? "succeeded" : read.status === "unknown" ? "unknown" : "submitted";
    await tx
      .update(storefrontCheckoutPaymentRefunds)
      .set({ status, updatedAt: now })
      .where(and(row, inArray(storefrontCheckoutPaymentRefunds.status, OPEN_STATUSES)));
  }

  return { reversed };
}
