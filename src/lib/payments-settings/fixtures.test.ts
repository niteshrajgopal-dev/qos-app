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
        checkout: { v2: Record<string, unknown> };
      };
      expect(findPublicPaymentSettingsLeaks(fixture.public)).toEqual([]);
      expect(JSON.stringify(fixture.checkout.v2)).not.toMatch(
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

  it("shows the unregistered store on the legacy path with no hosted return URLs", () => {
    const fixture = readFixture("unregistered.json") as {
      public: { withPaymentsService: Record<string, unknown> };
      tenantAdmin: { read: { current: { operator: Record<string, unknown> } } };
    };
    expect(fixture.public.withPaymentsService).toMatchObject({
      registration: "unregistered",
      locations: [{ locationPublicId: "loc_example_main", processingOwner: "legacy_qos", checkoutAvailable: true }],
      hostedCheckout: { returnUrl: null, cancelUrl: null },
    });
    expect(fixture.tenantAdmin.read.current.operator).toMatchObject({
      registration: "unregistered",
      merchantId: null,
      merchantReference: null,
      processingOwner: "legacy_qos",
    });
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
    expect(arabicPendingApproval.sort()).toEqual([
      "action.continueToPayment",
      "action.retry",
      "error.paymentsUnavailable",
    ]);
  });
});
