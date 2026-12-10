import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  CHECKOUT_COPY_KEYS,
  findPublicPaymentSettingsLeaks,
} from "@/lib/payments-settings/contract";
import {
  buildPollingSemanticsFixture,
  buildStoreFixture,
  FIXTURE_STORES,
} from "@/lib/payments-settings/fixture-builder";

const FIXTURE_DIR = path.join(process.cwd(), "fixtures/storefront-payments/v1");
const UPDATE = process.env.UPDATE_STOREFRONT_PAYMENT_FIXTURES === "1";

function readFixture(name: string) {
  return JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), "utf8")) as Record<string, unknown>;
}

function expectFixture(name: string, generated: unknown) {
  const serialized = `${JSON.stringify(generated, null, 2)}\n`;
  if (UPDATE) {
    mkdirSync(FIXTURE_DIR, { recursive: true });
    writeFileSync(path.join(FIXTURE_DIR, name), serialized);
  }
  expect(readFileSync(path.join(FIXTURE_DIR, name), "utf8")).toBe(serialized);
}

describe("storefront payment fixtures (QOS-243)", () => {
  it.each(FIXTURE_STORES.map((store) => [store.key, store] as const))(
    "%s fixture matches the contract code",
    (key, store) => {
      expectFixture(`${key}.json`, buildStoreFixture(store));
    },
  );

  it("polling semantics fixture matches the contract code", () => {
    expectFixture("polling-semantics.json", buildPollingSemanticsFixture());
  });

  it.each(FIXTURE_STORES.map((store) => store.key))(
    "%s public and customer examples expose no keys, vault references or operator-only settings",
    (key) => {
      const fixture = readFixture(`${key}.json`) as {
        public: Record<string, unknown>;
        checkout: Record<string, unknown>;
      };
      expect(findPublicPaymentSettingsLeaks(fixture.public)).toEqual([]);
      expect(JSON.stringify(fixture.checkout)).not.toMatch(
        /merchant|providerReference|diagnostics|idempotency|businessPaymentKey|kv-|whsec_|sk_test_/i,
      );
    },
  );

  it("keeps the Quotes and Azur return and cancel URLs and their own branch authorization", () => {
    const quotes = readFixture("quotes.json") as {
      public: { withPaymentsService: { hostedCheckout: Record<string, string>; locations: unknown[] } };
    };
    const azur = readFixture("azur.json") as {
      public: { withPaymentsService: { hostedCheckout: Record<string, string>; locations: unknown[] } };
    };

    expect(quotes.public.withPaymentsService.hostedCheckout).toMatchObject({
      returnUrl: "https://quotes.dev.qosapp.com/checkout/success",
      cancelUrl: "https://quotes.dev.qosapp.com/checkout/cancelled",
      allowedRedirectHosts: ["checkout.stripe.com"],
    });
    expect(quotes.public.withPaymentsService.locations).toEqual([
      { locationPublicId: "loc_hbz-stadium_a02d8b1b", processingOwner: "payments_service", checkoutAvailable: true },
      { locationPublicId: "loc_quotes_hbz", processingOwner: "payments_service", checkoutAvailable: true },
    ]);

    expect(azur.public.withPaymentsService.hostedCheckout).toMatchObject({
      returnUrl: "https://azur.dev.qosapp.com/checkout/success",
      cancelUrl: "https://azur.dev.qosapp.com/checkout/cancelled",
    });
    expect(azur.public.withPaymentsService.locations).toEqual([
      { locationPublicId: "loc_al-warqaa_a8e66638", processingOwner: "payments_service", checkoutAvailable: true },
      { locationPublicId: "loc_example_unauthorized", processingOwner: "legacy_qos", checkoutAvailable: true },
    ]);
  });

  it("blocks checkout for the unregistered store, which has no return URLs of its own", () => {
    const fixture = readFixture("unregistered.json") as {
      public: Record<string, Record<string, unknown>>;
      tenantAdmin: { read: { current: { operator: Record<string, unknown> } } };
      checkout: Record<string, unknown>;
    };
    for (const view of [fixture.public.withPaymentsService, fixture.public.rolledBackToLegacy]) {
      expect(view).toMatchObject({
        registration: "unregistered",
        locations: [{ locationPublicId: "loc_example_main", processingOwner: "legacy_qos", checkoutAvailable: false }],
        hostedCheckout: { returnUrl: null, cancelUrl: null },
      });
    }
    expect(fixture.tenantAdmin.read.current.operator).toMatchObject({
      registration: "unregistered",
      merchantId: null,
      merchantReference: null,
      processingOwner: "legacy_qos",
      newCheckoutsBlocked: true,
    });
    expect(Object.keys(fixture.checkout).sort()).toEqual(["blocked", "createRequest"]);
    expect(fixture.checkout.blocked).toEqual({
      httpStatus: 403,
      body: {
        error: "Checkout is not available for this storefront yet. No payment was taken.",
        field: "storefrontPublicId",
      },
      copyKey: "error.storefrontNotRegistered",
      appliesTo: ["contractVersion 1", "contractVersion 2", "legacy_qos", "payments_service"],
    });
  });

  it.each(["quotes", "azur"])("keeps %s checking out with Payments on and rolled back to legacy", (key) => {
    const fixture = readFixture(`${key}.json`) as {
      public: Record<string, { locations: Array<{ processingOwner: string; checkoutAvailable: boolean }> }>;
      tenantAdmin: { read: { current: { operator: Record<string, unknown> } } };
      checkout: Record<string, unknown>;
    };
    expect(fixture.tenantAdmin.read.current.operator.newCheckoutsBlocked).toBe(false);
    expect(fixture.tenantAdmin.read.current.operator.legacyCheckoutReturn).toEqual({
      source: key === "azur" ? "storefront_urls" : "server_checkout_urls",
      ready: true,
    });
    for (const view of [fixture.public.withPaymentsService, fixture.public.rolledBackToLegacy]) {
      expect(view.locations.every((location) => location.checkoutAvailable)).toBe(true);
    }
    expect(fixture.public.rolledBackToLegacy.locations.every((l) => l.processingOwner === "legacy_qos")).toBe(true);
    expect(Object.keys(fixture.checkout).sort()).toEqual(["createRequest", "v1", "v2"]);
  });

  it("marks every copy entry without approved Arabic instead of inventing it", () => {
    const fixture = readFixture("quotes.json") as {
      public: {
        withPaymentsService: {
          checkoutCopy: {
            entries: Record<string, { en: string; ar: string | null }>;
            arabicPendingApproval: string[];
          };
        };
      };
    };
    const { entries, arabicPendingApproval } = fixture.public.withPaymentsService.checkoutCopy;
    expect(Object.keys(entries).sort()).toEqual([...CHECKOUT_COPY_KEYS].sort());
    expect(arabicPendingApproval.sort()).toEqual(
      Object.entries(entries)
        .filter(([, entry]) => entry.ar === null)
        .map(([key]) => key)
        .sort(),
    );
    expect(arabicPendingApproval).toEqual([]);
  });

  it("publishes the Arabic approved for the checkout actions and errors verbatim", () => {
    const fixture = readFixture("quotes.json") as {
      public: { withPaymentsService: { checkoutCopy: { entries: Record<string, { ar: string | null }> } } };
    };
    const { entries } = fixture.public.withPaymentsService.checkoutCopy;
    expect(entries["action.continueToPayment"].ar).toBe("المتابعة إلى الدفع");
    expect(entries["action.retry"].ar).toBe("إعادة المحاولة");
    expect(entries["error.paymentsUnavailable"].ar).toBe(
      "خدمة الدفع غير متاحة مؤقتًا في هذا المتجر. لم يُخصم أي مبلغ.",
    );
    expect(entries["error.storefrontNotRegistered"].ar).toBe(
      "الدفع غير متاح في هذا المتجر بعد. لم يُخصم أي مبلغ.",
    );
  });
});
