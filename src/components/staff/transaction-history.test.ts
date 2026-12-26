import { describe, expect, it } from "vitest";
import type { StaffOrder } from "../../lib/staff/orders-view";
import { inHistoryRange, matchesRefund, transactionCsv } from "./transaction-history";

const order = {
  paymentAttemptPublicId: "pa_demo", locationPublicId: "loc_a", currency: "AED",
  amountMinor: 1050, paymentStatus: "succeeded", needsReconciliation: false,
  duplicateOfPaymentAttemptPublicId: null, provider: "stripe",
  processingOwner: "payments_service", providerMode: "sandbox", paidAt: null,
  createdAt: "2026-12-24T10:00:00Z", customerEmail: "private@example.invalid",
  refunds: { refundedMinor: 400, pendingMinor: 650, failedCount: 1 },
} as unknown as StaffOrder;

describe("transaction history", () => {
  it("includes the entire UTC end date and handles midnight across time zones", () => {
    expect(inHistoryRange("2026-12-25T03:59:59+04:00", "2026-12-24", "2026-12-24")).toBe(true);
    expect(inHistoryRange("2026-12-25T04:00:00+04:00", "", "2026-12-24")).toBe(false);
    expect(inHistoryRange("invalid", "2026-12-24", "")).toBe(false);
  });
  it("keeps partial, pending and failed history independently searchable", () => {
    for (const filter of ["partial", "pending", "failed"]) expect(matchesRefund(order, filter)).toBe(true);
    expect(matchesRefund(order, "full")).toBe(false);
    expect(matchesRefund({ ...order, refunds: undefined }, "pending")).toBe(false);
    expect(matchesRefund({ ...order, refunds: { refundedMinor: 1050, pendingMinor: 0, failedCount: 0 } }, "full")).toBe(true);
  });
  it("deducts settled amounts only, without customer data", () => {
    const csv = transactionCsv([order]);
    expect(csv).toContain('"1050","400","650","1","650"');
    expect(csv).not.toContain("private");
    expect(csv.split("\r\n")).toHaveLength(2);
  });
  it("does not allocate net revenue to duplicate, failed or unreconciled rows", () => {
    for (const change of [{ duplicateOfPaymentAttemptPublicId: "pa_other" }, { needsReconciliation: true }, { paymentStatus: "failed" as const }]) {
      expect(transactionCsv([{ ...order, ...change }]).endsWith(',""')).toBe(true);
    }
  });
  it("escapes quotes and spreadsheet formula prefixes", () => {
    const csv = transactionCsv([{ ...order, locationPublicId: '  =X("a,b")' }]);
    expect(csv).toContain("'  =X(");
    expect(csv).toContain('""a,b""');
  });
});
