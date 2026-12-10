import { describe, expect, it } from "vitest";

import {
  assertPublicPaymentSettingsAreSafe,
  defaultCheckoutCopy,
  defaultTenantPaymentSettings,
  findPublicPaymentSettingsLeaks,
  normalizeStoredTenantPaymentSettings,
  PaymentSettingsValidationError,
  toPublicStorefrontPaymentSettings,
  validateTenantPaymentSettings,
  type PaymentCapabilities,
  type TenantPaymentSettingsDocument,
} from "@/lib/payments-settings/contract";
import { FIXTURE_SHARED_ENV } from "@/lib/payments-settings/fixture-builder";
import { resolveOperatorPaymentBinding } from "@/lib/payments-settings/operator-binding";
import { buildOutcomeMessaging } from "@/lib/checkout/checkout-payment-outcome";

const CARD_ONLY: PaymentCapabilities = {
  hostedCheckout: "enabled",
  refunds: "enabled",
  partialRefunds: "enabled",
  paymentMethods: { card: "enabled", apple_pay: "unconfirmed", google_pay: "unconfirmed" },
};

const QUOTES_ENV = {
  ...FIXTURE_SHARED_ENV,
  PAYMENTS_PILOT_QUOTES_ENABLED: "true",
  PAYMENTS_QUOTES_MERCHANT_REFERENCE: "example-quotes-merchant-reference",
  PAYMENTS_QUOTES_EVENT_MERCHANT_ID: "00000000-0000-4000-8000-000000000001",
  PAYMENTS_QUOTES_RETURN_URL: "https://quotes.dev.qosapp.com/checkout/success",
  PAYMENTS_QUOTES_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancelled",
};

const QUOTES = { tenantPublicId: "ten_quotes_dev", storefrontPublicId: "stf_quotes_e748d7fc" };
const AZUR = { tenantPublicId: "ten_azur-caf_4a4b1b59", storefrontPublicId: "stf_azur_08f83237" };

function document(
  binding: ReturnType<typeof resolveOperatorPaymentBinding>,
  tenant = defaultTenantPaymentSettings(),
): TenantPaymentSettingsDocument {
  return { schemaVersion: 1, configVersion: 0, state: "default", ...binding, tenant };
}

function validationIssues(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PaymentSettingsValidationError);
    return (error as PaymentSettingsValidationError).issues;
  }
  throw new Error("Expected a validation error.");
}

describe("tenant payment settings validation (QOS-243)", () => {
  it("accepts the defaults every existing storefront reads", () => {
    expect(validateTenantPaymentSettings(defaultTenantPaymentSettings(), CARD_ONLY)).toEqual({
      schemaVersion: 1,
      paymentMethods: { enabled: ["card"], defaultMethod: "card" },
      checkoutCopy: { overrides: {} },
      branding: {},
    });
  });

  it.each([
    ["tenantPublicId", "ten_azur-caf_4a4b1b59"],
    ["storefrontPublicId", "stf_azur_08f83237"],
    ["tenantId", "00000000-0000-4000-8000-000000000999"],
    ["operator", { merchantId: "00000000-0000-4000-8000-000000000002" }],
    ["merchantId", "00000000-0000-4000-8000-000000000002"],
    ["merchantReference", "azur-sandbox"],
    ["processingOwner", "payments_service"],
    ["returnUrl", "https://attacker.example/checkout/success"],
    ["redirectAllowlist", ["attacker.example"]],
    ["capabilities", { paymentMethods: { apple_pay: "enabled" } }],
    ["configVersion", 99],
    ["stripeSecretKey", "sk_test_example"],
    ["signingSecretRef", "kv-qos-dev-runtime/payments-qos-event-signing-secret"],
  ])("refuses a tenant section that tries to set %s", (field, value) => {
    const issues = validationIssues(() =>
      validateTenantPaymentSettings({ ...defaultTenantPaymentSettings(), [field]: value }, CARD_ONLY),
    );
    expect(issues).toEqual([{ field: `tenant.${field}`, message: `${field} cannot be set here.` }]);
  });

  it("refuses payment methods the operator has not confirmed and a default outside the enabled list", () => {
    const issues = validationIssues(() =>
      validateTenantPaymentSettings(
        {
          ...defaultTenantPaymentSettings(),
          paymentMethods: { enabled: ["card", "apple_pay"], defaultMethod: "google_pay" },
        },
        CARD_ONLY,
      ),
    );
    expect(issues.map((issue) => issue.field)).toEqual([
      "tenant.paymentMethods.enabled",
      "tenant.paymentMethods.defaultMethod",
    ]);
  });

  it("keeps sandbox disclosures fixed and requires plain, sentence-case copy within its length", () => {
    const issues = validationIssues(() =>
      validateTenantPaymentSettings(
        {
          ...defaultTenantPaymentSettings(),
          checkoutCopy: {
            overrides: {
              "status.succeeded.body": { en: "Paid!" },
              "error.paymentsUnavailable": { en: "Try later." },
              "action.retry": { en: "TRY AGAIN NOW" },
              "action.continueToPayment": { en: "<b>Pay</b>" },
              "status.pending.title": { en: "x".repeat(81) },
            },
          },
        },
        CARD_ONLY,
      ),
    );
    expect(issues).toEqual([
      {
        field: "tenant.checkoutCopy.overrides.status.succeeded.body",
        message: "This message is fixed by QOS and cannot be changed.",
      },
      {
        field: "tenant.checkoutCopy.overrides.error.paymentsUnavailable",
        message: "This message is fixed by QOS and cannot be changed.",
      },
      {
        field: "tenant.checkoutCopy.overrides.action.retry.en",
        message: "Copy must be sentence case, not all capitals.",
      },
      {
        field: "tenant.checkoutCopy.overrides.action.continueToPayment.en",
        message: "Copy must be plain text without markup or control characters.",
      },
      {
        field: "tenant.checkoutCopy.overrides.status.pending.title.en",
        message: "Copy must be at most 80 characters.",
      },
    ]);
  });

  it("refuses button colours below WCAG AA text contrast or set without their pair", () => {
    expect(
      validationIssues(() =>
        validateTenantPaymentSettings(
          { ...defaultTenantPaymentSettings(), branding: { buttonBackground: "#CBB792", buttonText: "#FFFFFF" } },
          CARD_ONLY,
        ),
      )[0],
    ).toMatchObject({ field: "tenant.branding.buttonText" });
    expect(
      validationIssues(() =>
        validateTenantPaymentSettings(
          { ...defaultTenantPaymentSettings(), branding: { buttonBackground: "#2F2322" } },
          CARD_ONLY,
        ),
      )[0],
    ).toMatchObject({ field: "tenant.branding" });
  });

  it("drops a stored method that lost its capability instead of breaking the storefront", () => {
    const stored = {
      ...defaultTenantPaymentSettings(),
      paymentMethods: { enabled: ["apple_pay", "card"], defaultMethod: "apple_pay" },
    };
    expect(normalizeStoredTenantPaymentSettings(stored, CARD_ONLY).paymentMethods).toEqual({
      enabled: ["card"],
      defaultMethod: "card",
    });
    expect(normalizeStoredTenantPaymentSettings({ unexpected: true }, CARD_ONLY)).toEqual(
      defaultTenantPaymentSettings(),
    );
  });
});

describe("operator payment binding (QOS-243)", () => {
  it("registers Quotes for any bound branch and Azur for Al Warqaa only, from the server-side mapping", () => {
    const quotes = resolveOperatorPaymentBinding(QUOTES, QUOTES_ENV);
    expect(quotes.scope.authorizedBranches).toEqual({ mode: "any_bound_branch" });
    expect(quotes.operator).toMatchObject({
      registration: "registered",
      processingOwner: "payments_service",
      merchantId: "00000000-0000-4000-8000-000000000001",
      configurationComplete: true,
    });

    const azur = resolveOperatorPaymentBinding(AZUR, QUOTES_ENV);
    expect(azur.scope.authorizedBranches).toEqual({
      mode: "listed",
      locationPublicIds: ["loc_al-warqaa_a8e66638"],
    });
    expect(azur.operator).toMatchObject({
      registration: "registered",
      processingOwner: "legacy_qos",
      pilotEnabled: false,
      configurationComplete: false,
    });
    expect(azur.operator.missingConfiguration).toEqual([
      "PAYMENTS_AZUR_MERCHANT_REFERENCE",
      "PAYMENTS_AZUR_EVENT_MERCHANT_ID",
      "PAYMENTS_AZUR_RETURN_URL",
      "PAYMENTS_AZUR_CANCEL_URL",
    ]);
  });

  it("does not register a storefront that reuses a mapped storefront ID under another tenant", () => {
    const impostor = resolveOperatorPaymentBinding(
      { tenantPublicId: "ten_flower_dev", storefrontPublicId: "stf_quotes_e748d7fc" },
      QUOTES_ENV,
    );
    expect(impostor.operator).toMatchObject({
      registration: "unregistered",
      merchantId: null,
      merchantReference: null,
      processingOwner: "legacy_qos",
    });

    const wrongStorefront = resolveOperatorPaymentBinding(
      { tenantPublicId: "ten_quotes_dev", storefrontPublicId: "stf_azur_08f83237" },
      QUOTES_ENV,
    );
    expect(wrongStorefront.operator.registration).toBe("unregistered");
  });

  it("names invalid settings without echoing their values", () => {
    const binding = resolveOperatorPaymentBinding(QUOTES, {
      ...QUOTES_ENV,
      PAYMENTS_QUOTES_CANCEL_URL: "https://elsewhere.example/checkout/cancelled",
    });
    expect(binding.operator.configurationComplete).toBe(false);
    expect(JSON.stringify(binding.operator.missingConfiguration)).not.toContain("elsewhere.example");
    expect(binding.operator.missingConfiguration).toEqual([
      "PAYMENTS_QUOTES_RETURN_URL and PAYMENTS_QUOTES_CANCEL_URL must share the storefront origin.",
    ]);
  });
});

describe("public storefront payment settings (QOS-243)", () => {
  const context = { boundLocationPublicIds: ["loc_al-warqaa_a8e66638", "loc_other"], theme: null };

  it("publishes only the customer-facing subset", () => {
    const binding = resolveOperatorPaymentBinding(AZUR, {
      ...FIXTURE_SHARED_ENV,
      PAYMENTS_PILOT_AZUR_ENABLED: "true",
      PAYMENTS_AZUR_MERCHANT_REFERENCE: "example-azur-merchant-reference",
      PAYMENTS_AZUR_EVENT_MERCHANT_ID: "00000000-0000-4000-8000-000000000002",
      PAYMENTS_AZUR_RETURN_URL: "https://azur.dev.qosapp.com/checkout/success",
      PAYMENTS_AZUR_CANCEL_URL: "https://azur.dev.qosapp.com/checkout/cancelled",
    });
    const published = toPublicStorefrontPaymentSettings(document(binding), context);
    const serialized = JSON.stringify(published);

    expect(Object.keys(published).sort()).toEqual([
      "branding",
      "checkout",
      "checkoutCopy",
      "configVersion",
      "contractVersion",
      "currency",
      "environment",
      "hostedCheckout",
      "isTest",
      "locations",
      "paymentMethods",
      "registration",
      "storefrontPublicId",
    ]);
    for (const secret of [
      "example-azur-merchant-reference",
      "00000000-0000-4000-8000-000000000002",
      FIXTURE_SHARED_ENV.PAYMENTS_SERVICE_APPLICATION_ID!,
      "ten_azur-caf_4a4b1b59",
      "PAYMENTS_",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(published.locations).toEqual([
      { locationPublicId: "loc_al-warqaa_a8e66638", processingOwner: "payments_service", checkoutAvailable: true },
      { locationPublicId: "loc_other", processingOwner: "legacy_qos", checkoutAvailable: true },
    ]);
  });

  it("reports checkout unavailable at an authorized branch when the pilot is on but not configured", () => {
    const binding = resolveOperatorPaymentBinding(AZUR, { PAYMENTS_PILOT_AZUR_ENABLED: "true" });
    const published = toPublicStorefrontPaymentSettings(document(binding), context);
    expect(published.locations[0]).toEqual({
      locationPublicId: "loc_al-warqaa_a8e66638",
      processingOwner: "payments_service",
      checkoutAvailable: false,
    });
  });

  it("reports Azur's legacy branches unavailable until Azur has safe return URLs of its own", () => {
    const withoutUrls = resolveOperatorPaymentBinding(AZUR, FIXTURE_SHARED_ENV);
    expect(withoutUrls.operator.legacyCheckoutReturn).toEqual({ source: "storefront_urls", ready: false });
    expect(toPublicStorefrontPaymentSettings(document(withoutUrls), context).locations).toEqual([
      { locationPublicId: "loc_al-warqaa_a8e66638", processingOwner: "legacy_qos", checkoutAvailable: false },
      { locationPublicId: "loc_other", processingOwner: "legacy_qos", checkoutAvailable: false },
    ]);

    const withUrls = resolveOperatorPaymentBinding(AZUR, {
      ...FIXTURE_SHARED_ENV,
      PAYMENTS_AZUR_RETURN_URL: "https://azur.dev.qosapp.com/checkout/success",
      PAYMENTS_AZUR_CANCEL_URL: "https://azur.dev.qosapp.com/checkout/cancelled",
    });
    expect(withUrls.operator.legacyCheckoutReturn).toEqual({ source: "storefront_urls", ready: true });
    expect(
      toPublicStorefrontPaymentSettings(document(withUrls), context).locations.every((l) => l.checkoutAvailable),
    ).toBe(true);
  });

  it("keeps Quotes legacy checkout on the server-wide redirect without store URLs", () => {
    const binding = resolveOperatorPaymentBinding(QUOTES, FIXTURE_SHARED_ENV);
    expect(binding.operator.legacyCheckoutReturn).toEqual({ source: "server_checkout_urls", ready: true });
    expect(
      toPublicStorefrontPaymentSettings(document(binding), context).locations.every((l) => l.checkoutAvailable),
    ).toBe(true);
  });

  it("refuses to publish when an operator value would carry a key or vault reference", () => {
    const binding = resolveOperatorPaymentBinding(QUOTES, {
      ...QUOTES_ENV,
      PAYMENTS_SERVICE_ALLOWED_REDIRECT_HOSTS: "kv-qos-dev-runtime/stripe-secret-key",
    });
    expect(() => toPublicStorefrontPaymentSettings(document(binding), context)).toThrow(/Key Vault reference/);
  });

  it.each([
    [{ merchantId: "x" }, "operator-only field"],
    [{ providerAccountId: "acct" }, "operator-only field"],
    [{ applicationId: "x" }, "operator-only field"],
    [{ signingSecret: "x" }, "operator-only field"],
    [{ vaultRef: "x" }, "operator-only field"],
    [{ note: "sk_test_51Example" }, "Stripe key"],
    [{ note: "sk_live_51Example" }, "Stripe key"],
    [{ note: "whsec_abc" }, "webhook signing secret"],
    [{ note: "kv-qos-dev-runtime/payments-qos-event-signing-secret" }, "Key Vault reference"],
    [{ note: "@Microsoft.KeyVault(SecretUri=https://kv.vault.azure.net/secrets/x)" }, "Key Vault reference"],
    [{ note: "PAYMENTS_QUOTES_EVENT_MERCHANT_ID" }, "setting name"],
    [{ note: "2892f474-3a95-4a48-b47d-6c5de846fd0a" }, "internal UUID"],
  ])("detects %j as a public leak", (value, label) => {
    expect(findPublicPaymentSettingsLeaks({ nested: [value] }).join()).toContain(label);
    expect(() => assertPublicPaymentSettingsAreSafe(value)).toThrow();
  });

  it("gives old storefronts defaults: card, approved copy and branding from the published theme", () => {
    const binding = resolveOperatorPaymentBinding(QUOTES, QUOTES_ENV);
    const published = toPublicStorefrontPaymentSettings(document(binding), {
      boundLocationPublicIds: ["loc_quotes_hbz"],
      theme: {
        schemaVersion: 1,
        preset: "generic_retail_baseline",
        colors: { primary: "#14532D", accent: "#EC4899", background: "#FFF7ED", text: "#1F2937" },
        typography: { body: "inter", display: "system-ui" },
      },
    });

    expect(published.configVersion).toBe(0);
    expect(published.paymentMethods).toEqual({
      available: [{ method: "card", isDefault: true }],
      defaultMethod: "card",
    });
    expect(published.branding).toMatchObject({ buttonBackground: "#14532D", buttonText: "#FFFFFF" });
    expect(published.branding.contrastRatio).toBeGreaterThanOrEqual(4.5);
    const succeeded = buildOutcomeMessaging("succeeded");
    expect(published.checkoutCopy.entries["status.succeeded.title"]).toEqual({
      en: succeeded.titleEn,
      ar: succeeded.titleAr,
      announce: "polite",
    });
    expect(published.checkoutCopy.entries["status.failed.title"].announce).toBe("assertive");
  });

  it("falls back to readable button text when the theme colour cannot reach AA", () => {
    const binding = resolveOperatorPaymentBinding(QUOTES, QUOTES_ENV);
    const published = toPublicStorefrontPaymentSettings(document(binding), {
      boundLocationPublicIds: [],
      theme: {
        schemaVersion: 1,
        preset: "hospitality_baseline",
        colors: { primary: "#777777", accent: "#CBB792", background: "#F5F1E9", text: "#2F2322" },
        typography: { body: "inter", display: "young-serif" },
      },
    });
    expect(published.branding.contrastRatio).toBeGreaterThanOrEqual(4.5);
  });

  it("clears approved Arabic when a tenant changes the English, so the storefront never pairs mismatched copy", () => {
    const binding = resolveOperatorPaymentBinding(QUOTES, QUOTES_ENV);
    const tenant = validateTenantPaymentSettings(
      {
        ...defaultTenantPaymentSettings(),
        checkoutCopy: { overrides: { "status.pending.title": { en: "Waiting for your bank" } } },
      },
      binding.operator.capabilities,
    );
    const published = toPublicStorefrontPaymentSettings(document(binding, tenant), context);
    expect(published.checkoutCopy.entries["status.pending.title"]).toMatchObject({
      en: "Waiting for your bank",
      ar: null,
    });
    expect(published.checkoutCopy.arabicPendingApproval).toContain("status.pending.title");
  });

  it("has approved Arabic for every default copy entry", () => {
    const pending = Object.entries(defaultCheckoutCopy())
      .filter(([, entry]) => entry.ar === null)
      .map(([key]) => key);
    expect(pending).toEqual([]);
  });

  it("fits the approved Arabic within each entry's length limit", () => {
    for (const [key, entry] of Object.entries(defaultCheckoutCopy())) {
      expect(entry.ar?.length ?? 0, key).toBeLessThanOrEqual(entry.maxLength);
    }
  });

  it("clears the approved Arabic action when a tenant rewords its English", () => {
    const binding = resolveOperatorPaymentBinding(QUOTES, QUOTES_ENV);
    const tenant = validateTenantPaymentSettings(
      {
        ...defaultTenantPaymentSettings(),
        checkoutCopy: { overrides: { "action.retry": { en: "Retry payment" } } },
      },
      binding.operator.capabilities,
    );
    const published = toPublicStorefrontPaymentSettings(document(binding, tenant), context);
    expect(published.checkoutCopy.entries["action.retry"]).toMatchObject({ en: "Retry payment", ar: null });
    expect(published.checkoutCopy.arabicPendingApproval).toEqual(["action.retry"]);
  });
});
