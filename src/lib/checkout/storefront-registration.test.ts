import { describe, expect, it } from "vitest";

import { readCheckoutPaymentConfig } from "@/lib/checkout/payment-config";
import { isUnregisteredStorefrontCheckoutBlocked } from "@/lib/checkout/storefront-registration";
import { resolveOperatorPaymentBinding } from "@/lib/payments-settings/operator-binding";

const QUOTES = { tenantPublicId: "ten_quotes_dev", storefrontPublicId: "stf_quotes_e748d7fc" };
const AZUR = { tenantPublicId: "ten_azur-caf_4a4b1b59", storefrontPublicId: "stf_azur_08f83237" };
const INDEPENDENT = { tenantPublicId: "ten_independent_example", storefrontPublicId: "stf_independent_example" };

const SERVER_URLS = readCheckoutPaymentConfig({
  STRIPE_CHECKOUT_SUCCESS_URL: "https://quotes.dev.qosapp.com/checkout/success",
  STRIPE_CHECKOUT_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancelled",
});
const RETURN_BASE = readCheckoutPaymentConfig({ CHECKOUT_PAYMENT_RETURN_BASE_URL: "https://quotes.dev.qosapp.com" });
const QOS_ONLY = readCheckoutPaymentConfig({ BETTER_AUTH_URL: "http://localhost:3000" });

describe("unregistered storefront checkout block", () => {
  it("blocks only storefronts without a server-side registration when a redirect points at a storefront", () => {
    for (const config of [SERVER_URLS, RETURN_BASE]) {
      expect(isUnregisteredStorefrontCheckoutBlocked(INDEPENDENT, config)).toBe(true);
      expect(isUnregisteredStorefrontCheckoutBlocked(QUOTES, config)).toBe(false);
      expect(isUnregisteredStorefrontCheckoutBlocked(AZUR, config)).toBe(false);
    }
    expect(isUnregisteredStorefrontCheckoutBlocked(INDEPENDENT, QOS_ONLY)).toBe(false);
  });

  it("treats a registered storefront ID used by another tenant, or a missing tenant, as unregistered", () => {
    expect(
      isUnregisteredStorefrontCheckoutBlocked(
        { tenantPublicId: "ten_impostor", storefrontPublicId: QUOTES.storefrontPublicId },
        SERVER_URLS,
      ),
    ).toBe(true);
    expect(
      isUnregisteredStorefrontCheckoutBlocked(
        { tenantPublicId: AZUR.tenantPublicId, storefrontPublicId: QUOTES.storefrontPublicId },
        SERVER_URLS,
      ),
    ).toBe(true);
    expect(
      isUnregisteredStorefrontCheckoutBlocked({ tenantPublicId: null, storefrontPublicId: "stf_any" }, SERVER_URLS),
    ).toBe(true);
  });

  it("never blocks a registered store because its owner is legacy_qos", () => {
    const env = {
      STRIPE_CHECKOUT_SUCCESS_URL: "https://quotes.dev.qosapp.com/checkout/success",
      STRIPE_CHECKOUT_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancelled",
    };
    for (const store of [QUOTES, AZUR]) {
      for (const flags of [{}, { PAYMENTS_PILOT_QUOTES_ENABLED: "true", PAYMENTS_PILOT_AZUR_ENABLED: "true" }]) {
        const { operator } = resolveOperatorPaymentBinding(store, { ...env, ...flags });
        expect(operator.newCheckoutsBlocked).toBe(false);
      }
    }
    expect(resolveOperatorPaymentBinding(INDEPENDENT, env).operator).toMatchObject({
      processingOwner: "legacy_qos",
      newCheckoutsBlocked: true,
    });
  });

  it("reports an unregistered store as blocked when the redirect settings are invalid", () => {
    const { operator } = resolveOperatorPaymentBinding(INDEPENDENT, {
      STRIPE_CHECKOUT_SUCCESS_URL: "https://quotes.dev.qosapp.com/checkout/success",
    });
    expect(operator.newCheckoutsBlocked).toBe(true);
  });
});
