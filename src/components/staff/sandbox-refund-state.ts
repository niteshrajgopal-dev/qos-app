import type { StaffPaymentAttemptSummary } from "@/lib/checkout/payment-refunds";
import type { StaffOrder } from "@/lib/staff/orders-view";

type Payment = Pick<StaffOrder, "paymentAttemptPublicId" | "processingOwner" | "currency" | "amountMinor">;

export function fullRefundRequest(order: Payment) {
  return {
    operationId: `staff.full.${order.paymentAttemptPublicId}`,
    amountMinor: order.amountMinor,
  };
}

export function refundState(order: Payment, payment: StaffPaymentAttemptSummary) {
  if (
    payment.paymentAttemptPublicId !== order.paymentAttemptPublicId ||
    payment.processingOwner !== order.processingOwner ||
    payment.amountMinor !== order.amountMinor ||
    payment.currency !== order.currency ||
    payment.status !== "succeeded" ||
    payment.needsReconciliation !== false ||
    !Array.isArray(payment.refunds)
  ) return "review";

  if (payment.refunds.length === 0) return "ready";
  const seen = new Set<string>();
  let settled = 0;
  let pending = 0;
  for (const refund of payment.refunds) {
    if (!refund.refundPublicId || seen.has(refund.refundPublicId) ||
      refund.processingOwner !== order.processingOwner || refund.currency !== order.currency ||
      !Number.isSafeInteger(refund.amountMinor) || refund.amountMinor <= 0) return "review";
    seen.add(refund.refundPublicId);
    if (refund.status === "succeeded") settled += refund.amountMinor;
    else if (refund.status === "pending" || refund.status === "submitted" || refund.status === "unknown") pending += refund.amountMinor;
    else if (refund.status === "not_submitted" && payment.refunds.length === 1 &&
      refund.amountMinor === order.amountMinor) return "retry";
    else return "review";
  }
  if (settled + pending > order.amountMinor) return "review";
  if (pending) return "pending";
  return settled === order.amountMinor ? "refunded" : "partial";
}

export function refundRequest(order: Payment, settled: number, input: string) {
  const remaining = order.amountMinor - settled;
  if (!Number.isSafeInteger(settled) || settled < 0 || remaining <= 0) return null;
  if (input && !/^\d{1,10}(?:\.\d{1,2})?$/.test(input)) return null;
  const [whole, fraction = ""] = input.split(".");
  const amountMinor = input ? Number(whole) * 100 + Number(fraction.padEnd(2, "0")) : remaining;
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > remaining) return null;
  if (amountMinor === order.amountMinor) return fullRefundRequest(order);
  return { operationId: `staff.split.${order.paymentAttemptPublicId}.${settled}.${amountMinor}`, amountMinor };
}

export function canShowRefund(
  role: string | null,
  order: Pick<StaffOrder, "providerMode" | "paymentStatus" | "currency" | "amountMinor">,
) {
  return role === "administrator" && order.providerMode === "sandbox" &&
    order.paymentStatus === "succeeded" && order.currency === "AED" &&
    Number.isSafeInteger(order.amountMinor) && order.amountMinor > 0;
}
