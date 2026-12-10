import { describe, expect, it } from "vitest";

import {
  isLegacyCheckoutRedirectReady,
  LegacyRedirectUnavailableError,
  resolveLegacyCheckoutRedirect,
  withStripeSessionPlaceholder,
} from "@/lib/checkout/legacy-redirect";

const QUOTES = { tenantPublicId: "ten_quotes_dev", storefrontPublicId: "stf_quotes_e748d7fc" };
const AZUR = { tenantPublicId: "ten_azur-caf_4a4b1b59", storefrontPublicId: "stf_azur_08f83237" };
const SERVER_WIDE = {
  returnUrl: "https://quotes.dev.qosapp.com/checkout/success?session_id={CHECKOUT_SESSION_ID}",
  cancelUrl: "https://quotes.dev.qosapp.com/checkout/cancelled",
};
const AZUR_ENV = {
  PAYMENTS_AZUR_RETURN_URL: "https://azur.dev.qosapp.com/checkout/success",
  PAYMENTS_AZUR_CANCEL_URL: "https://azur.dev.qosapp.com/checkout/cancelled",
};

describe("withStripeSessionPlaceholder", () => {
  it("adds the session placeholder unencoded so Stripe can substitute it", () => {
    expect(withStripeSessionPlaceholder("https://azur.dev.qosapp.com/checkout/success")).toBe(
      "https://azur.dev.qosapp.com/checkout/success?session_id={CHECKOUT_SESSION_ID}",
    );
    expect(withStripeSessionPlaceholder("https://azur.dev.qosapp.com/checkout/success?lang=ar")).toBe(
      "https://azur.dev.qosapp.com/checkout/success?lang=ar&session_id={CHECKOUT_SESSION_ID}",
    );
  });

  it("keeps a placeholder the operator already configured", () => {
    expect(withStripeSessionPlaceholder(SERVER_WIDE.returnUrl)).toBe(SERVER_WIDE.returnUrl);
  });
});

describe("resolveLegacyCheckoutRedirect", () => {
  it("returns Azur to its own success and cancel pages", () => {
    expect(resolveLegacyCheckoutRedirect(AZUR, SERVER_WIDE, AZUR_ENV)).toEqual({
      returnUrl: "https://azur.dev.qosapp.com/checkout/success?session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://azur.dev.qosapp.com/checkout/cancelled",
    });
  });

  it("keeps Quotes, unregistered storefronts and a reused Azur storefront ID on the server-wide redirect", () => {
    expect(resolveLegacyCheckoutRedirect(QUOTES, SERVER_WIDE, AZUR_ENV)).toBe(SERVER_WIDE);
    expect(
      resolveLegacyCheckoutRedirect(
        { tenantPublicId: "ten_other", storefrontPublicId: "stf_other" },
        SERVER_WIDE,
        AZUR_ENV,
      ),
    ).toBe(SERVER_WIDE);
    expect(
      resolveLegacyCheckoutRedirect(
        { tenantPublicId: "ten_other", storefrontPublicId: AZUR.storefrontPublicId },
        SERVER_WIDE,
        AZUR_ENV,
      ),
    ).toBe(SERVER_WIDE);
    expect(resolveLegacyCheckoutRedirect({ ...AZUR, tenantPublicId: null }, SERVER_WIDE, AZUR_ENV)).toBe(
      SERVER_WIDE,
    );
  });

  it.each([
    ["missing", {}],
    ["missing a cancel URL", { PAYMENTS_AZUR_RETURN_URL: AZUR_ENV.PAYMENTS_AZUR_RETURN_URL }],
    ["not HTTPS", { ...AZUR_ENV, PAYMENTS_AZUR_RETURN_URL: "http://azur.dev.qosapp.com/checkout/success" }],
    ["on two origins", { ...AZUR_ENV, PAYMENTS_AZUR_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancelled" }],
    ["carrying a fragment", { ...AZUR_ENV, PAYMENTS_AZUR_CANCEL_URL: `${AZUR_ENV.PAYMENTS_AZUR_CANCEL_URL}#x` }],
    ["not a URL", { ...AZUR_ENV, PAYMENTS_AZUR_RETURN_URL: "azur success" }],
  ])("refuses Azur when its URLs are %s, never falling back to the Quotes redirect", (_name, env) => {
    expect(() => resolveLegacyCheckoutRedirect(AZUR, SERVER_WIDE, env)).toThrow(LegacyRedirectUnavailableError);
    expect(isLegacyCheckoutRedirectReady(AZUR, env)).toBe(false);
  });

  it("names settings, never their values, when it refuses", () => {
    expect(() =>
      resolveLegacyCheckoutRedirect(AZUR, SERVER_WIDE, {
        ...AZUR_ENV,
        PAYMENTS_AZUR_RETURN_URL: "http://secret-host.example/checkout/success",
      }),
    ).toThrow(/^PAYMENTS_AZUR_RETURN_URL must be an absolute HTTPS URL\.$/);
  });

  it("reports readiness for each store", () => {
    expect(isLegacyCheckoutRedirectReady(AZUR, AZUR_ENV)).toBe(true);
    expect(isLegacyCheckoutRedirectReady(QUOTES, {})).toBe(true);
  });
});
