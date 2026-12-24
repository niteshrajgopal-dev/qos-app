import type { CheckoutPaymentOutcomeStatus } from "@/lib/checkout/checkout-payment-outcome-contract";
import type { CheckoutQuoteResponse } from "@/lib/checkout/checkout-quote-contract";

export type StaffOrderException =
  | "needs_reconciliation"
  | "duplicate_payment"
  | "payment_failed"
  | "payment_unknown";

export type StaffOrderLine = {
  quantity: number;
  displayNameEn: string;
  lineTotalMinor: number;
};

export type RefundTotals = { refundedMinor: number; pendingMinor: number; failedCount: number };

export function refundLabel(order: { amountMinor: number; refunds?: RefundTotals }) {
  const totals = order.refunds;
  if (!totals) return null;
  if (totals.pendingMinor > 0) return "Refund pending";
  if (totals.refundedMinor >= order.amountMinor && totals.refundedMinor > 0) return "Refunded";
  if (totals.refundedMinor > 0) return "Partially refunded";
  if (totals.failedCount > 0) return "Refund failed";
  return null;
}

export type StaffOrder = {
  refunds?: RefundTotals;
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
  /** The attempt's stored provider column, passed through unchanged. */
  provider: string;
  providerMode: "sandbox" | "fixture";
  amountMinor: number;
  currency: string;
  createdAt: string;
  paidAt: string | null;
  needsReconciliation: boolean;
  exception: StaffOrderException | null;
  /** Set on every later succeeded attempt for an already paid basket version. */
  duplicateOfPaymentAttemptPublicId: string | null;
  lines: StaffOrderLine[];
};

/** Totals for the whole branch scope, not only the loaded page. */
export type StaffOrdersSummary = {
  financials?: Array<RefundTotals & {
    currency: string;
    grossMinor: number;
    netMinor: number;
    fullCount: number;
    partialCount: number;
    pendingCount: number;
  }>;
  attempts: number;
  paidOrders: number;
  exceptions: number;
  /** One entry per currency; amounts in different currencies are never added. */
  revenue: Array<{ currency: string; amountMinor: number }>;
};

export function fulfilmentFromQuote(
  snapshot: Pick<CheckoutQuoteResponse, "fees"> | null | undefined,
): "collection" | "delivery" {
  return snapshot?.fees?.some((fee) => fee.kind === "delivery") ? "delivery" : "collection";
}

export function orderException(attempt: {
  status: string;
  needsReconciliation: boolean;
  duplicatePayment?: boolean;
}): StaffOrderException | null {
  if (attempt.needsReconciliation) return "needs_reconciliation";
  if (attempt.status === "succeeded" && attempt.duplicatePayment) return "duplicate_payment";
  if (attempt.status === "failed") return "payment_failed";
  if (attempt.status === "unknown") return "payment_unknown";
  return null;
}

/**
 * A paid order counts toward revenue once per basket version. Attempts held
 * for reconciliation and later duplicates of a paid version are exceptions.
 */
export function isPaidOrder(
  order: Pick<StaffOrder, "paymentStatus" | "needsReconciliation" | "duplicateOfPaymentAttemptPublicId">,
) {
  return (
    order.paymentStatus === "succeeded" &&
    !order.needsReconciliation &&
    order.duplicateOfPaymentAttemptPublicId === null
  );
}

export function isExceptionOrder(order: Pick<StaffOrder, "exception" | "needsReconciliation">) {
  return order.exception !== null || order.needsReconciliation;
}

export const ORDERS_PAGE_SIZE_DEFAULT = 50;
export const ORDERS_PAGE_SIZE_MAX = 200;

export function resolveOrdersPageSize(value: string | number | null | undefined) {
  const parsed = typeof value === "number" ? value : Number.parseInt(value ?? "", 10);
  if (!Number.isInteger(parsed) || parsed < 1) return ORDERS_PAGE_SIZE_DEFAULT;
  return Math.min(parsed, ORDERS_PAGE_SIZE_MAX);
}

export function paidObligationKey(order: Pick<StaffOrder, "basketPublicId" | "basketVersion">) {
  return `${order.basketPublicId}:${order.basketVersion}`;
}
