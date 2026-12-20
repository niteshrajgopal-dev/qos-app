import type { CheckoutPaymentOutcomeStatus } from "@/lib/checkout/checkout-payment-outcome-contract";
import type { CheckoutQuoteResponse } from "@/lib/checkout/checkout-quote-contract";

export type StaffOrderException = "needs_reconciliation" | "payment_failed" | "payment_unknown";

export type StaffOrderLine = {
  quantity: number;
  displayNameEn: string;
  lineTotalMinor: number;
};

export type StaffOrder = {
  paymentAttemptPublicId: string;
  quotePublicId: string;
  basketPublicId: string;
  basketVersion: number;
  customerName: string;
  customerEmail: string;
  locationPublicId: string;
  locationName: string;
  storefrontPublicId: string;
  storefrontName: string;
  channel: "online_store";
  fulfilment: "collection" | "delivery";
  paymentStatus: CheckoutPaymentOutcomeStatus;
  processingOwner: "legacy_qos" | "payments_service";
  amountMinor: number;
  currency: string;
  createdAt: string;
  paidAt: string | null;
  needsReconciliation: boolean;
  exception: StaffOrderException | null;
  lines: StaffOrderLine[];
};

export function fulfilmentFromQuote(
  snapshot: Pick<CheckoutQuoteResponse, "fees"> | null | undefined,
): "collection" | "delivery" {
  return snapshot?.fees?.some((fee) => fee.kind === "delivery") ? "delivery" : "collection";
}

export function orderException(attempt: {
  status: string;
  needsReconciliation: boolean;
}): StaffOrderException | null {
  if (attempt.needsReconciliation) return "needs_reconciliation";
  if (attempt.status === "failed") return "payment_failed";
  if (attempt.status === "unknown") return "payment_unknown";
  return null;
}

export function isPaidOrder(order: Pick<StaffOrder, "paymentStatus">) {
  return order.paymentStatus === "succeeded";
}

export function isExceptionOrder(order: Pick<StaffOrder, "exception" | "needsReconciliation">) {
  return order.exception !== null || order.needsReconciliation;
}

export function paidObligationKey(order: Pick<StaffOrder, "basketPublicId" | "basketVersion">) {
  return `${order.basketPublicId}:${order.basketVersion}`;
}
