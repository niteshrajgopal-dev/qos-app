import { describe, expect, it } from "vitest";
import { refundRequest, canShowRefund, fullRefundRequest, refundState } from "./sandbox-refund-state";

const order = {
  paymentAttemptPublicId: "pa_example",
  amountMinor: 1260,
  currency: "AED",
  processingOwner: "payments_service",
} as const;
const payment = { ...order, status: "succeeded", needsReconciliation: false, refunds: [] };
const refund = { ...order, refundPublicId: "rf_example", status: "succeeded" } as const;

describe("staff sandbox refunds", () => {
  it("limits the action to paid AED sandbox orders and administrators", () => {
    const paid = { ...order, providerMode: "sandbox", paymentStatus: "succeeded" } as const;
    expect(canShowRefund("administrator", paid)).toBe(true);
    expect(canShowRefund("user", paid)).toBe(false);
    expect(canShowRefund(null, paid)).toBe(false);
    expect(canShowRefund("administrator", { ...paid, providerMode: "fixture" })).toBe(false);
    expect(canShowRefund("administrator", { ...paid, paymentStatus: "pending" })).toBe(false);
    expect(canShowRefund("administrator", { ...paid, currency: "USD" })).toBe(false);
  });

  it("validates minor units and distinguishes equal split refunds from retries", () => {
    const first = refundRequest(order, 0, "6.30");
    expect(first?.amountMinor).toBe(630);
    expect(refundRequest(order, 0, "6.3")).toEqual(first);
    expect(refundRequest(order, 630, "")?.amountMinor).toBe(630);
    expect(refundRequest(order, 630, "")?.operationId).not.toBe(first?.operationId);
    for (const invalid of ["-1", "0", "0.001", "6.31", "1e2", " "]) {
      expect(refundRequest(order, 630, invalid)).toBeNull();
    }
  });

  it("uses one stable full refund key per attempt across retries", () => {
    expect(refundState(order, payment)).toBe("ready");
    expect(fullRefundRequest(order)).toEqual({ operationId: "staff.full.pa_example", amountMinor: 1260 });
    expect(fullRefundRequest({ ...order, paymentAttemptPublicId: "pa_other" }).operationId)
      .not.toBe(fullRefundRequest(order).operationId);
  });

  it("requires the same successful, reconciled payment", () => {
    for (const patch of [
      { status: "pending" }, { needsReconciliation: true }, { amountMinor: 1050 },
      { currency: "USD" }, { paymentAttemptPublicId: "pa_other" }, { processingOwner: "legacy_qos" as const },
    ]) {
      expect(refundState(order, { ...payment, ...patch })).toBe("review");
    }
  });

  it("checks the persisted refund and blocks a second full refund", () => {
    expect(refundState(order, { ...payment, refunds: [refund] })).toBe("refunded");
    expect(refundState(order, { ...payment, refunds: [refund, refund] })).toBe("review");
    expect(refundState(order, { ...payment, refunds: [{ ...refund, amountMinor: 100 }] })).toBe("partial");
    for (const status of ["unknown", "pending", "submitted"] as const) {
      expect(refundState(order, { ...payment, refunds: [{ ...refund, status }] })).toBe("pending");
    }
    expect(refundState(order, { ...payment, refunds: [{ ...refund, status: "not_submitted" }] })).toBe("retry");
    expect(refundState(order, { ...payment, refunds: [{ ...refund, status: "failed" }] })).toBe("review");
  });
});
