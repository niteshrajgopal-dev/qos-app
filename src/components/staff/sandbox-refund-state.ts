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
  const [refund] = payment.refunds;
  if (
    payment.refunds.length !== 1 ||
    refund.processingOwner !== order.processingOwner ||
    refund.currency !== order.currency ||
    refund.amountMinor !== order.amountMinor ||
    !refund.refundPublicId
  ) return "review";

  if (refund.status === "succeeded") return "refunded";
  if (refund.status === "not_submitted") return "retry";
  if (refund.status === "pending" || refund.status === "unknown") return "pending";
  return "review";
}

export function canShowRefund(
  role: string | null,
  order: Pick<StaffOrder, "providerMode" | "paymentStatus" | "currency" | "amountMinor">,
) {
  return role === "administrator" && order.providerMode === "sandbox" &&
    order.paymentStatus === "succeeded" && order.currency === "AED" &&
    Number.isSafeInteger(order.amountMinor) && order.amountMinor > 0;
}
