import { describe, expect, it, vi } from "vitest";
import type { DbClient } from "@/db/client";
import { createAuthenticatedPaymentAttempt } from "./checkout-payment-attempt";

const { readScope, blocking } = vi.hoisted(() => ({ readScope: vi.fn(), blocking: vi.fn() }));
vi.mock("@/lib/basket/customer-basket", () => ({
  withCustomerBasketScope: readScope, CustomerBasketError: class extends Error {},
}));
vi.mock("@/lib/checkout/payment-obligations", () => ({ findBlockingPayment: blocking }));
vi.mock("@/lib/payments-service/service-attempt", () => ({
  LEGACY_QOS_OWNER: "legacy_qos", PAYMENTS_SERVICE_OWNER: "payments_service",
}));
vi.mock("@/lib/checkout/stripe-provider", () => ({}));
vi.mock("@/lib/payments-settings/routing", () => ({}));
vi.mock("@/lib/checkout/legacy-redirect", () => ({}));
vi.mock("@/lib/checkout/storefront-registration", () => ({}));
vi.mock("@/lib/checkout/payment-config", () => ({}));
vi.mock("@/lib/basket/menu-eligibility", () => ({}));
vi.mock("@/lib/tenant/context", () => ({}));
vi.mock("@/lib/payments-service/config", () => ({}));

const input = { resumeAttemptId: "pa_a", quotePublicId: "qt_a", basketPublicId: "bag_a", basketVersion: 4 };
const url = "https://checkout.stripe.com/c/pay/cs_test_original";
const handoff = { kind: "hosted_checkout_url", url };
const quote = { ...input, version: 1, currency: "AED", totalMinor: 1260, isTest: true };
const attempt = {
  amountMinor: 1260, currency: "AED", processingOwner: "payments_service",
  handoffSnapshot: handoff, quoteSnapshot: quote,
};
const open = {
  id: "a", quoteId: "q", status: "provider_handoff", paymentAttemptPublicId: "pa_a",
  quotePublicId: "qt_a", basketVersion: 4,
};

function resume(body: Record<string, unknown> = input) {
  return createAuthenticatedPaymentAttempt({} as DbClient, new Request("https://example.test/"), {
    storefrontPublicId: "store_a", locationPublicId: "branch_a",
  }, body);
}

function arrange(rows: unknown[] = [attempt], blocker: unknown = open, baskets: unknown[] = [{ id: "b" }]) {
  blocking.mockResolvedValue(blocker);
  const tx = {
    select: vi.fn().mockReturnThis(), from: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(), for: vi.fn().mockResolvedValueOnce(baskets).mockResolvedValueOnce(rows),
  };
  readScope.mockImplementation((_db, _request, _context, read) => read(tx, {
    tenantId: "t", customerUserId: "c", binding: { storefrontId: "s", locationId: "l", menuId: "m" },
  }));
  return tx;
}

describe("resume an existing sandbox handoff", () => {
  it("uses the same attempt, quote and hosted URL without a create or provider call", async () => {
    const tx = arrange();
    await expect(resume()).resolves.toMatchObject({
      status: "provider_handoff", paymentAttemptPublicId: "pa_a", quotePublicId: "qt_a",
      handoff: { url, sessionId: "pa_a" }, totalMinor: 1260,
    });
    expect(blocking).toHaveBeenCalledWith(tx, { tenantId: "t", customerUserId: "c", basketId: "b", basketVersion: 4 });
    expect(tx.for).toHaveBeenCalledTimes(2);
  });
  it("never converts a mixed resume and create request into a new payment", async () => {
    await expect(resume({ ...input, operationId: "another" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(resume({ ...input, basketVersion: 0 })).rejects.toMatchObject({ statusCode: 400 });
  });
  it("fails closed when the scoped basket or final eligible row disappears", async () => {
    arrange([attempt], open, []);
    await expect(resume()).rejects.toMatchObject({ statusCode: 409 });
    arrange([]);
    await expect(resume()).rejects.toMatchObject({ statusCode: 409 });
  });
  it.each([null, { ...open, basketVersion: 3 }, { ...open, status: "succeeded" },
    { ...open, status: "unknown" }, { ...open, status: "pending" },
    { ...open, paymentAttemptPublicId: "pa_b" }, { ...open, quotePublicId: "qt_b" },
  ])("rejects an ineligible obligation %j", async blocker => {
    arrange([attempt], blocker);
    await expect(resume()).rejects.toMatchObject({ statusCode: 409 });
  });
  it.each([{ ...attempt, amountMinor: 2 }, { ...attempt, handoffSnapshot: null },
    { ...attempt, quoteSnapshot: { ...quote, basketPublicId: "bag_b" } },
    { ...attempt, handoffSnapshot: { ...handoff, url: "https://elsewhere.invalid/c/pay/cs_test_a" } },
    { ...attempt, handoffSnapshot: { ...handoff, url: "https://checkout.stripe.com/c/pay/cs_live_other" } },
  ])("rejects mismatched or unsafe snapshots %j", async row => {
    arrange([row]);
    await expect(resume()).rejects.toMatchObject({ statusCode: 409 });
  });
});
