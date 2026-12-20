import { describe, expect, it } from "vitest";

import type { CheckoutQuoteResponse } from "@/lib/checkout/checkout-quote-contract";
import {
  fulfilmentFromQuote,
  isExceptionOrder,
  isPaidOrder,
  orderException,
  paidObligationKey,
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
    amountMinor: 3600,
    currency: "AED",
    createdAt: "2026-12-20T12:00:00.000Z",
    paidAt: "2026-12-20T12:01:00.000Z",
    needsReconciliation: false,
    exception: null,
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
});
