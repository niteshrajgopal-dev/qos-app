import { describe, expect, it } from "vitest";

import {
  findMerchantKeyByEventMerchantId,
  isPaymentsPilotEnabled,
  PAYMENTS_MERCHANT_MAPPINGS,
  PaymentsServiceConfigError,
  readPaymentsMerchantRuntime,
  readPaymentsServiceApiConfig,
  selectPilotMerchantForCheckout,
} from "@/lib/payments-service/config";

const API_ENV = {
  PAYMENTS_SERVICE_MODE: "sandbox",
  PAYMENTS_SERVICE_BASE_URL: "https://payments-api.dev.example.test",
  PAYMENTS_SERVICE_TOKEN_SCOPE: "api://payments-api-dev/.default",
  PAYMENTS_SERVICE_APPLICATION_ID: "2892f474-3a95-4a48-b47d-6c5de846fd0a",
};

const QUOTES_CHECKOUT = {
  tenantPublicId: "ten_quotes_dev",
  storefrontPublicId: "stf_quotes_e748d7fc",
  locationPublicId: "loc_quotes_hbz",
};

const AZUR_CHECKOUT = {
  tenantPublicId: "ten_azur-caf_4a4b1b59",
  storefrontPublicId: "stf_azur_08f83237",
  locationPublicId: "loc_al-warqaa_a8e66638",
};

describe("Payments pilot flags", () => {
  it("are off by default for both stores", () => {
    expect(isPaymentsPilotEnabled("quotes", {})).toBe(false);
    expect(isPaymentsPilotEnabled("azur", {})).toBe(false);
    expect(selectPilotMerchantForCheckout(QUOTES_CHECKOUT, {})).toBeNull();
    expect(selectPilotMerchantForCheckout(AZUR_CHECKOUT, {})).toBeNull();
  });

  it("enable each store independently and only for the literal value true", () => {
    const quotesOnly = { PAYMENTS_PILOT_QUOTES_ENABLED: "true" };
    expect(selectPilotMerchantForCheckout(QUOTES_CHECKOUT, quotesOnly)?.key).toBe("quotes");
    expect(selectPilotMerchantForCheckout(AZUR_CHECKOUT, quotesOnly)).toBeNull();

    const azurOnly = { PAYMENTS_PILOT_AZUR_ENABLED: "true" };
    expect(selectPilotMerchantForCheckout(QUOTES_CHECKOUT, azurOnly)).toBeNull();
    expect(selectPilotMerchantForCheckout(AZUR_CHECKOUT, azurOnly)?.key).toBe("azur");

    expect(isPaymentsPilotEnabled("quotes", { PAYMENTS_PILOT_QUOTES_ENABLED: "1" })).toBe(false);
    expect(isPaymentsPilotEnabled("quotes", { PAYMENTS_PILOT_QUOTES_ENABLED: "TRUE" })).toBe(false);
  });

  it("route only the mapped tenant, storefront and Azur branch", () => {
    const env = { PAYMENTS_PILOT_QUOTES_ENABLED: "true", PAYMENTS_PILOT_AZUR_ENABLED: "true" };
    expect(
      selectPilotMerchantForCheckout({ ...AZUR_CHECKOUT, locationPublicId: "loc_other" }, env),
    ).toBeNull();
    expect(
      selectPilotMerchantForCheckout({ ...AZUR_CHECKOUT, storefrontPublicId: "stf_other" }, env),
    ).toBeNull();
    expect(
      selectPilotMerchantForCheckout({ ...QUOTES_CHECKOUT, locationPublicId: "loc_quotes_hct" }, env)
        ?.key,
    ).toBe("quotes");
    expect(
      selectPilotMerchantForCheckout({ ...QUOTES_CHECKOUT, tenantPublicId: "ten_flowers_dev" }, env),
    ).toBeNull();
  });

  it("holds the Azur mapping supplied for the pilot and the Quotes ids already in QOS", () => {
    expect(PAYMENTS_MERCHANT_MAPPINGS.azur).toMatchObject({
      tenantPublicId: "ten_azur-caf_4a4b1b59",
      storefrontPublicId: "stf_azur_08f83237",
      locationPublicIds: ["loc_al-warqaa_a8e66638"],
    });
    expect(PAYMENTS_MERCHANT_MAPPINGS.quotes).toMatchObject({
      tenantPublicId: "ten_quotes_dev",
      storefrontPublicId: "stf_quotes_e748d7fc",
      locationPublicIds: null,
    });
  });
});

describe("Payments service API configuration", () => {
  it("accepts only the sandbox mode", () => {
    expect(readPaymentsServiceApiConfig(API_ENV)).toMatchObject({
      mode: "sandbox",
      baseUrl: "https://payments-api.dev.example.test",
      allowedRedirectHosts: ["checkout.stripe.com"],
    });

    for (const mode of [undefined, "live", "production", "test"]) {
      expect(() =>
        readPaymentsServiceApiConfig({ ...API_ENV, PAYMENTS_SERVICE_MODE: mode }),
      ).toThrow(PaymentsServiceConfigError);
    }
  });

  it("rejects a non-HTTPS base URL, a path, a non-default scope and a bad application id", () => {
    expect(() =>
      readPaymentsServiceApiConfig({ ...API_ENV, PAYMENTS_SERVICE_BASE_URL: "http://payments.example.test" }),
    ).toThrow(/HTTPS/);
    expect(() =>
      readPaymentsServiceApiConfig({
        ...API_ENV,
        PAYMENTS_SERVICE_BASE_URL: "https://payments.example.test/v1",
      }),
    ).toThrow(/without a path/);
    expect(() =>
      readPaymentsServiceApiConfig({ ...API_ENV, PAYMENTS_SERVICE_TOKEN_SCOPE: "Payments.Create" }),
    ).toThrow(/\/\.default/);
    expect(() =>
      readPaymentsServiceApiConfig({ ...API_ENV, PAYMENTS_SERVICE_APPLICATION_ID: "qos" }),
    ).toThrow(/UUID/);
  });

  it("requires a merchant reference and same-origin return URLs per store", () => {
    const azurEnv = {
      PAYMENTS_AZUR_MERCHANT_REFERENCE: "azur-sandbox",
      PAYMENTS_AZUR_EVENT_MERCHANT_ID: "AE398875-A612-4A96-9E9B-47695DA58DC0",
      PAYMENTS_AZUR_RETURN_URL: "https://azur.example.test/checkout/success",
      PAYMENTS_AZUR_CANCEL_URL: "https://azur.example.test/checkout/cancelled",
    };

    expect(readPaymentsMerchantRuntime("azur", azurEnv)).toMatchObject({
      merchantReference: "azur-sandbox",
      eventMerchantId: "ae398875-a612-4a96-9e9b-47695da58dc0",
      returnUrl: "https://azur.example.test/checkout/success",
    });
    for (const eventMerchantId of [undefined, "azur-sandbox"]) {
      expect(() =>
        readPaymentsMerchantRuntime("azur", {
          ...azurEnv,
          PAYMENTS_AZUR_EVENT_MERCHANT_ID: eventMerchantId,
        }),
      ).toThrow(/PAYMENTS_AZUR_EVENT_MERCHANT_ID/);
    }
    expect(() => readPaymentsMerchantRuntime("quotes", azurEnv)).toThrow(
      /PAYMENTS_QUOTES_MERCHANT_REFERENCE/,
    );
    expect(() =>
      readPaymentsMerchantRuntime("azur", {
        ...azurEnv,
        PAYMENTS_AZUR_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancelled",
      }),
    ).toThrow(/share the storefront origin/);
  });
});

describe("Payments event merchant routing", () => {
  const QUOTES_MERCHANT = "5c0e7c1e-0d2a-4f3b-9b8e-2f1d9a7c6b5a";
  const AZUR_MERCHANT = "ae398875-a612-4a96-9e9b-47695da58dc0";
  const env = {
    PAYMENTS_QUOTES_EVENT_MERCHANT_ID: QUOTES_MERCHANT,
    PAYMENTS_AZUR_EVENT_MERCHANT_ID: AZUR_MERCHANT.toUpperCase(),
  };

  it("selects the store whose configured Payments merchant signed the event, pilot flag or not", () => {
    expect(findMerchantKeyByEventMerchantId(QUOTES_MERCHANT, env)).toBe("quotes");
    expect(findMerchantKeyByEventMerchantId(AZUR_MERCHANT, env)).toBe("azur");
    expect(
      findMerchantKeyByEventMerchantId(AZUR_MERCHANT, { ...env, PAYMENTS_PILOT_AZUR_ENABLED: "true" }),
    ).toBe("azur");
  });

  it("returns no store for an unmapped, missing or malformed merchant", () => {
    expect(findMerchantKeyByEventMerchantId("0b9c2f4e-8a61-4d2e-9f3a-1c5b7d9e0f12", env)).toBeNull();
    expect(findMerchantKeyByEventMerchantId(QUOTES_MERCHANT, {})).toBeNull();
    expect(
      findMerchantKeyByEventMerchantId(QUOTES_MERCHANT, { PAYMENTS_QUOTES_EVENT_MERCHANT_ID: "quotes-sandbox" }),
    ).toBeNull();
  });

  it("refuses to route when two stores share one Payments merchant", () => {
    expect(() =>
      findMerchantKeyByEventMerchantId(QUOTES_MERCHANT, {
        PAYMENTS_QUOTES_EVENT_MERCHANT_ID: QUOTES_MERCHANT,
        PAYMENTS_AZUR_EVENT_MERCHANT_ID: QUOTES_MERCHANT,
      }),
    ).toThrow(PaymentsServiceConfigError);
  });
});
