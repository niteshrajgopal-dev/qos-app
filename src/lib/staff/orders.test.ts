import { describe, expect, it } from "vitest";

import type { CheckoutQuoteResponse } from "@/lib/checkout/checkout-quote-contract";
import {
  fulfilmentFromQuote,
  isExceptionOrder,
  isPaidOrder,
  orderException,
  paidObligationKey,
  resolveOrdersPageSize,
  type StaffOrder,
} from "@/lib/staff/orders";

function quote(fees: CheckoutQuoteResponse["fees"] = []): Pick<CheckoutQuoteResponse, "fees"> {
  return { fees };
}

function order(overrides: Partial<StaffOrder> = {}): StaffOrder {
  return {
    paymentAttemptPublicId: "pay_test",
    quotePublicId: "qte_test",
    basketPublicId: "bsk_test",
    basketVersion: 1,
    customerName: "Pilot customer",
    customerEmail: "pilot@example.com",
    locationPublicId: "loc_quotes_hbz",
    locationName: "HBZ Stadium",
    storefrontPublicId: "stf_quotes_e748d7fc",
    storefrontName: "Quotes storefront",
    channel: "online_store",
    fulfilment: "collection",
    paymentStatus: "succeeded",
    processingOwner: "payments_service",
    provider: "stripe",
    providerMode: "sandbox",
    amountMinor: 3600,
    currency: "AED",
    createdAt: "2026-12-20T12:00:00.000Z",
    paidAt: "2026-12-20T12:01:00.000Z",
    needsReconciliation: false,
    exception: null,
    duplicateOfPaymentAttemptPublicId: null,
    lines: [{ quantity: 2, displayNameEn: "Flat white", lineTotalMinor: 3600 }],
    ...overrides,
  };
}

describe("authoritative order mapping (QOS-256)", () => {
  it("uses delivery fulfilment only when the paid quote carried a delivery fee", () => {
    expect(fulfilmentFromQuote(quote([{ kind: "delivery", labelEn: "Delivery", labelAr: "توصيل", amountMinor: 800 }]))).toBe(
      "delivery",
    );
    expect(fulfilmentFromQuote(quote([{ kind: "service", labelEn: "Service", labelAr: "خدمة", amountMinor: 200 }]))).toBe(
      "collection",
    );
    expect(fulfilmentFromQuote(quote([]))).toBe("collection");
    expect(fulfilmentFromQuote(null)).toBe("collection");
  });

  it("treats a succeeded attempt as the single paid order for its basket version", () => {
    const paid = order();
    expect(isPaidOrder(paid)).toBe(true);
    expect(isExceptionOrder(paid)).toBe(false);
    expect(paidObligationKey(paid)).toBe("bsk_test:1");
  });

  it("flags reconciliation, failed and unknown attempts as exceptions without minting a second paid order", () => {
    expect(orderException({ status: "succeeded", needsReconciliation: true })).toBe("needs_reconciliation");
    expect(orderException({ status: "failed", needsReconciliation: false })).toBe("payment_failed");
    expect(orderException({ status: "unknown", needsReconciliation: false })).toBe("payment_unknown");
    expect(orderException({ status: "pending", needsReconciliation: false })).toBeNull();
    expect(isExceptionOrder(order({ paymentStatus: "failed", exception: "payment_failed", paidAt: null }))).toBe(true);
    expect(isPaidOrder(order({ paymentStatus: "failed", exception: "payment_failed", paidAt: null }))).toBe(false);
  });

  it("keeps an attempt flagged for reconciliation out of paid orders and revenue", () => {
    const flagged = order({ needsReconciliation: true, exception: "needs_reconciliation" });
    expect(isPaidOrder(flagged)).toBe(false);
    expect(isExceptionOrder(flagged)).toBe(true);
  });

  it("flags every succeeded attempt of a duplicated basket version and counts only the first as paid", () => {
    expect(orderException({ status: "succeeded", needsReconciliation: false, duplicatePayment: true })).toBe("duplicate_payment");
    expect(orderException({ status: "succeeded", needsReconciliation: true, duplicatePayment: true })).toBe("needs_reconciliation");
    expect(orderException({ status: "succeeded", needsReconciliation: false, duplicatePayment: false })).toBeNull();

    const first = order({ paymentAttemptPublicId: "pay_first", exception: "duplicate_payment" });
    const second = order({
      paymentAttemptPublicId: "pay_second",
      exception: "duplicate_payment",
      duplicateOfPaymentAttemptPublicId: "pay_first",
    });
    expect(paidObligationKey(first)).toBe(paidObligationKey(second));
    expect([first, second].filter(isPaidOrder).map((row) => row.paymentAttemptPublicId)).toEqual(["pay_first"]);
    expect([first, second].every(isExceptionOrder)).toBe(true);
  });

  it("defaults the page size to 50 and caps it at 200", () => {
    expect(resolveOrdersPageSize(null)).toBe(50);
    expect(resolveOrdersPageSize(undefined)).toBe(50);
    expect(resolveOrdersPageSize("")).toBe(50);
    expect(resolveOrdersPageSize("abc")).toBe(50);
    expect(resolveOrdersPageSize("0")).toBe(50);
    expect(resolveOrdersPageSize("-4")).toBe(50);
    expect(resolveOrdersPageSize("10")).toBe(10);
    expect(resolveOrdersPageSize("200")).toBe(200);
    expect(resolveOrdersPageSize("5000")).toBe(200);
    expect(resolveOrdersPageSize(75)).toBe(75);
  });
});
