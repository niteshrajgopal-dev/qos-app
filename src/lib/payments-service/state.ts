import type { PaymentsStatus } from "@/lib/payments-service/client";
import type { CheckoutPaymentOutcomeStatus } from "@/lib/checkout/checkout-payment-outcome-contract";

const TERMINAL = new Set<CheckoutPaymentOutcomeStatus>([
  "succeeded",
  "failed",
  "cancelled",
  "expired",
]);

export function isTerminalCheckoutStatus(status: CheckoutPaymentOutcomeStatus) {
  return TERMINAL.has(status);
}

/** Normalised Payments status to the QOS attempt status shown to customers. */
export function mapPaymentsStatusToCheckoutStatus(
  status: PaymentsStatus,
): CheckoutPaymentOutcomeStatus {
  switch (status) {
    case "succeeded":
    case "partially_refunded":
    case "refunded":
      return "succeeded";
    case "failed":
      return "failed";
    case "canceled":
      return "cancelled";
    case "unknown":
      return "unknown";
    default:
      return "provider_handoff";
  }
}

export type ServiceTransition = {
  status: CheckoutPaymentOutcomeStatus;
  changed: boolean;
  /** The proposal was stale or regressive and did not change the attempt. */
  ignored: boolean;
  /** Conflicting terminal evidence; an operator must reconcile before any refund. */
  flagReconciliation: boolean;
};

/**
 * Events carry no revision, so ordering is decided here. A terminal state is
 * never regressed to an in-flight state. Conflicting terminal evidence keeps
 * or adopts `succeeded` so a captured payment is never lost, and flags the
 * attempt for reconciliation.
 */
export function resolveServiceTransition(
  current: CheckoutPaymentOutcomeStatus,
  proposed: CheckoutPaymentOutcomeStatus,
): ServiceTransition {
  if (current === proposed) {
    return { status: current, changed: false, ignored: false, flagReconciliation: false };
  }

  if (!TERMINAL.has(current)) {
    return { status: proposed, changed: true, ignored: false, flagReconciliation: false };
  }

  if (!TERMINAL.has(proposed)) {
    return { status: current, changed: false, ignored: true, flagReconciliation: false };
  }

  if (proposed === "succeeded") {
    return { status: "succeeded", changed: true, ignored: false, flagReconciliation: true };
  }

  return {
    status: current,
    changed: false,
    ignored: true,
    flagReconciliation: current === "succeeded",
  };
}
