import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { QOS_STATES } from "@/components/qos-states";
import { defaultCheckoutCopy, findPublicPaymentSettingsLeaks } from "@/lib/payments-settings/contract";
import { STAFF_UI_COPY } from "@/lib/staff/locale";

import { PAYMENT_READINESS_TRANSLATION_GAPS, paymentReadinessCopy } from "./copy";
import {
  fixturePayload,
  fixtureSelection,
  incompleteAzurPayload,
  inconsistentAzurPayload,
  publishedManifestNotReadyPayload,
  readStorefrontPaymentFixture,
  rollbackPayload,
} from "./fixtures";
import { PaymentReadinessPanel } from "./PaymentReadinessPanel";
import type { PaymentReadinessAuthorizedPayload, PaymentReadinessPanelProps } from "./types";

const SECRET_PATTERNS = /sk_test_|sk_live_|whsec_|kv-|vault\.azure\.net|@Microsoft\.KeyVault|providerAccountId|bindingKey/;
const CONFIGURED_IN_QOS = "Configured in QOS";
const PROVIDER_ACCESS_NOT_VERIFIED = "Provider access not verified";
const NEXT_CHECK =
  "Confirm live authorization, webhook delivery and provider availability in Payments Studio. A local preview cannot establish those.";
const PAYMENTS_READY = "Payments ready";
const QUOTES_ADOPTED_LOCATIONS = ["loc_quotes_al_ain_zoo", "loc_quotes_hbz", "loc_quotes_hct"] as const;

function renderPanel(props: PaymentReadinessPanelProps) {
  return renderToStaticMarkup(createElement(PaymentReadinessPanel, props));
}

function locationBlock(html: string, locationPublicId: string) {
  const marker = `data-location="${locationPublicId}"`;
  const start = html.indexOf(marker);
  expect(start, locationPublicId).toBeGreaterThan(-1);
  const open = html.lastIndexOf("<li", start);
  const end = html.indexOf("</li>", start);
  return html.slice(open, end + 5);
}

function expectNoLiveProviderImplication(html: string) {
  expect(html).not.toContain(PAYMENTS_READY);
  expect(html).not.toContain('data-provider-ready="true"');
  expect(html).not.toContain('data-payments-ready="true"');
  expect(html).not.toContain('data-icon="shield-check"');
  expect(html).not.toContain('data-provider-access-verified="true"');
  expect(html).not.toContain('aria-label="Verified"');
  expect(html).not.toContain('aria-label="Payments ready"');
}

function quotesAdoptedPayload(): PaymentReadinessAuthorizedPayload {
  const payload = fixturePayload("quotes");
  return {
    document: {
      ...structuredClone(payload.document),
      scope: {
        ...payload.document.scope,
        authorizedBranches: { mode: "listed", locationPublicIds: [...QUOTES_ADOPTED_LOCATIONS] },
      },
    },
    publicSummary: {
      ...structuredClone(payload.publicSummary),
      locations: QUOTES_ADOPTED_LOCATIONS.map((locationPublicId) => ({
        locationPublicId,
        processingOwner: "payments_service",
        checkoutAvailable: true,
      })),
    },
  };
}

function authorized(store: "quotes" | "azur" | "unregistered"): PaymentReadinessPanelProps {
  return {
    selection: fixtureSelection(store),
    requestStatus: "authorized",
    payload: fixturePayload(store),
  };
}

function quotesPublicRegistrationDisagrees(): PaymentReadinessAuthorizedPayload {
  const payload = fixturePayload("quotes");
  return {
    document: structuredClone(payload.document),
    publicSummary: { ...structuredClone(payload.publicSummary), registration: "unregistered" },
  };
}

function quotesConfigVersionsDiffer(): PaymentReadinessAuthorizedPayload {
  const payload = fixturePayload("quotes");
  return {
    document: { ...structuredClone(payload.document), configVersion: payload.document.configVersion + 1 },
    publicSummary: structuredClone(payload.publicSummary),
  };
}

function quotesNoAvailableMethods(): PaymentReadinessAuthorizedPayload {
  const payload = fixturePayload("quotes");
  const publicSummary = structuredClone(payload.publicSummary);
  return {
    document: structuredClone(payload.document),
    publicSummary: {
      ...publicSummary,
      paymentMethods: { ...publicSummary.paymentMethods, available: [] },
    },
  };
}

function operatorSecrets(store: "quotes" | "azur" | "unregistered") {
  const document = readStorefrontPaymentFixture(store).tenantAdmin.read.current;
  return [
    document.scope.tenantPublicId,
    document.operator.merchantId,
    document.operator.merchantReference,
    document.operator.providerAccountId,
  ].filter((value): value is string => Boolean(value));
}

describe("PaymentReadinessPanel", () => {
  it.each(["quotes", "azur"] as const)("renders the %s store public summary, sandbox, methods, currency and readiness", (store) => {
    const html = renderPanel(authorized(store));
    const fixture = readStorefrontPaymentFixture(store);
    const publicSummary = fixture.public.withPaymentsService;
    const copy = paymentReadinessCopy("en");

    expect(html).toContain(copy.title);
    expect(html).toContain(publicSummary.storefrontPublicId);
    expect(html).toContain("sandbox");
    expect(html).toContain("AED");
    expect(html).toContain("card");
    expect(html).toContain('data-qos-configured="true"');
    expect(html).toContain('data-provider-access-verified="false"');
    expect(html).toContain(CONFIGURED_IN_QOS);
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).toContain(NEXT_CHECK);
    expect(html).toContain(copy.checkoutAvailable);
    expectNoLiveProviderImplication(html);
    expect(html).not.toContain(QOS_STATES.verified.label);
    for (const location of publicSummary.locations) {
      expect(html).toContain(location.locationPublicId);
    }
    if (store === "azur") {
      expect(html).toContain('data-location="loc_example_unauthorized"');
      expect(html).toContain('data-processing-owner="legacy_qos"');
      expect(html).toContain('data-branch-authorized="false"');
      expect(html).toContain(copy.legacyCheckoutAvailable);
      expect(html).toContain(copy.unauthorizedBranch);
      expect(html).toMatch(/data-location="loc_example_unauthorized"[^>]*data-qos-configured="false"/);
      const warqaa = locationBlock(html, "loc_al-warqaa_a8e66638");
      expect(warqaa).toContain(CONFIGURED_IN_QOS);
      expect(warqaa).toContain(copy.checkoutAvailable);
      expect(warqaa).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
      expect(warqaa).toContain('data-checkout-available="true"');
      const unauthorized = locationBlock(html, "loc_example_unauthorized");
      expect(unauthorized).not.toContain(CONFIGURED_IN_QOS);
      expect(unauthorized).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    } else {
      expect(html).toContain('data-legacy-checkout-available="false"');
      for (const location of publicSummary.locations) {
        const row = locationBlock(html, location.locationPublicId);
        expect(row).toContain(CONFIGURED_IN_QOS);
        expect(row).toContain(copy.checkoutAvailable);
        expect(row).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
        expect(row).toContain('data-qos-configured="true"');
        expect(row).toContain('data-checkout-available="true"');
        expect(row).toContain('data-provider-access-verified="false"');
      }
    }
    expect(html).toContain('data-section="public-summary"');
    expect(html).toContain('dir="ltr"');
  });

  it("renders the unregistered fixture as not ready with the approved unregistered message", () => {
    const html = renderPanel(authorized("unregistered"));
    const fixture = readStorefrontPaymentFixture("unregistered");
    expect(html).toContain(fixture.public.withPaymentsService.storefrontPublicId);
    expect(html).toContain('data-qos-configured="false"');
    expect(html).toContain(paymentReadinessCopy("en").paymentsNotReady);
    expect(html).toContain(QOS_STATES.inactive.label);
    expect(html).toContain(paymentReadinessCopy("en").unregisteredCheckout);
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).toContain(NEXT_CHECK);
    expect(html).not.toContain(CONFIGURED_IN_QOS);
    expectNoLiveProviderImplication(html);
  });

  it("treats loading, unknown, unavailable and unauthorized as distinct states", () => {
    const stale = fixturePayload("quotes");
    const selection = fixtureSelection("quotes");
    const copy = paymentReadinessCopy("en");

    const loading = renderPanel({ selection, requestStatus: "loading", payload: stale });
    expect(loading).toContain('data-panel-state="loading"');
    expect(loading).toContain(copy.loading);
    expect(loading).toContain('aria-busy="true"');
    expect(loading).not.toContain(stale.publicSummary.storefrontPublicId);

    const unknown = renderPanel({ selection, requestStatus: "unknown", payload: stale });
    expect(unknown).toContain('data-panel-state="unknown"');
    expect(unknown).toContain(STAFF_UI_COPY.en.unableToLoadWorkspace);
    expect(unknown).not.toContain(stale.publicSummary.storefrontPublicId);

    const unavailable = renderPanel({ selection, requestStatus: "unavailable", payload: stale });
    expect(unavailable).toContain('data-panel-state="unavailable"');
    expect(unavailable).toContain(defaultCheckoutCopy()["error.paymentsUnavailable"].en);
    expect(unavailable).not.toContain(stale.publicSummary.storefrontPublicId);

    const unauthorized = renderPanel({ selection, requestStatus: "unauthorized", payload: stale });
    expect(unauthorized).toContain('data-panel-state="unauthorized"');
    expect(unauthorized).toContain(STAFF_UI_COPY.en.noAccessToBusiness);
    expect(unauthorized).not.toContain(stale.publicSummary.storefrontPublicId);
  });

  it("discards stale data on a store change and rejects mismatched scope", () => {
    const quotesHtml = renderPanel(authorized("quotes"));
    expect(quotesHtml).toContain("stf_quotes_e748d7fc");
    expect(quotesHtml).toContain("loc_hbz-stadium_a02d8b1b");

    const switched = renderPanel({
      selection: fixtureSelection("azur"),
      requestStatus: "authorized",
      payload: fixturePayload("quotes"),
    });
    expect(switched).toContain('data-panel-state="mismatch"');
    expect(switched).toContain(copyMismatchBody());
    expect(switched).not.toContain("stf_quotes_e748d7fc");
    expect(switched).not.toContain("loc_hbz-stadium_a02d8b1b");
    expect(switched).not.toContain("loc_quotes_hbz");
    expect(switched).not.toContain("stf_azur_08f83237");
  });

  it("does not show provider ready when a published manifest has an incomplete provider", () => {
    const html = renderPanel({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload: publishedManifestNotReadyPayload(),
    });
    expect(html).toContain('data-qos-configured="false"');
    expect(html).toContain(QOS_STATES.config_required.label);
    expect(html).toContain(QOS_STATES.published.label);
    expect(html).toContain("Published payment route unavailable");
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).not.toContain(CONFIGURED_IN_QOS);
    expect(html).not.toContain(QOS_STATES.verified.label);
    expectNoLiveProviderImplication(html);
  });

  it("renders rollback as legacy checkout without Payments ready", () => {
    const html = renderPanel({
      selection: fixtureSelection("azur"),
      requestStatus: "authorized",
      payload: rollbackPayload("azur"),
    });
    const copy = paymentReadinessCopy("en");
    expect(html).toContain('data-qos-configured="false"');
    expect(html).toContain('data-legacy-checkout-available="true"');
    expect(html).toContain(copy.legacyCheckoutAvailable);
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).not.toContain(CONFIGURED_IN_QOS);
    expectNoLiveProviderImplication(html);
  });

  it("renders incomplete Azur missing configuration as safe messages, not env names", () => {
    const html = renderPanel({
      selection: fixtureSelection("azur"),
      requestStatus: "authorized",
      payload: incompleteAzurPayload(),
    });
    const copy = paymentReadinessCopy("en");
    expect(html).toContain('data-qos-configured="false"');
    expect(html).toContain('data-location="loc_al-warqaa_a8e66638"');
    expect(html).toContain(copy.paymentsNotReady);
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).toContain("Merchant reference is missing.");
    expect(html).toContain("Merchant id is missing.");
    expect(html).toContain("Return URL is missing.");
    expect(html).toContain("Cancel URL is missing.");
    expect(html).not.toContain("PAYMENTS_AZUR_MERCHANT_REFERENCE");
    expect(html).not.toContain("PAYMENTS_AZUR_EVENT_MERCHANT_ID");
    expect(html).not.toContain("PAYMENTS_AZUR_RETURN_URL");
    expect(html).not.toContain("PAYMENTS_AZUR_CANCEL_URL");
    expect(html).not.toMatch(/PAYMENTS_|STRIPE_|CHECKOUT_/);
    expect(html).not.toContain(CONFIGURED_IN_QOS);
    expectNoLiveProviderImplication(html);
  });

  it("renders inconsistent Azur settings as not Payments ready", () => {
    const html = renderPanel({
      selection: fixtureSelection("azur"),
      requestStatus: "authorized",
      payload: inconsistentAzurPayload(),
    });
    expect(html).toContain('data-qos-configured="false"');
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).not.toContain(CONFIGURED_IN_QOS);
    expect(html).not.toMatch(/PAYMENTS_AZUR_/);
    expectNoLiveProviderImplication(html);
  });

  it("does not render Payments ready when public and admin registration disagree", () => {
    const html = renderPanel({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload: quotesPublicRegistrationDisagrees(),
    });
    expect(html).toContain('data-qos-configured="false"');
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).not.toContain(CONFIGURED_IN_QOS);
    expectNoLiveProviderImplication(html);
  });

  it("does not render Payments ready when public and admin configuration versions differ", () => {
    const html = renderPanel({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload: quotesConfigVersionsDiffer(),
    });
    expect(html).toContain('data-qos-configured="false"');
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).not.toContain(CONFIGURED_IN_QOS);
    expectNoLiveProviderImplication(html);
  });

  it("does not render Payments ready on the store or any branch when no methods are available", () => {
    const html = renderPanel({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload: quotesNoAvailableMethods(),
    });
    expect(html).toContain('data-qos-configured="false"');
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).not.toContain(CONFIGURED_IN_QOS);
    expectNoLiveProviderImplication(html);
    for (const location of quotesNoAvailableMethods().publicSummary.locations) {
      const row = locationBlock(html, location.locationPublicId);
      expect(row).not.toContain(CONFIGURED_IN_QOS);
      expect(row).toContain('data-qos-configured="false"');
      expect(row).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    }
  });

  it("renders only approved public summary fields and no secrets, vault values or extra ids", () => {
    for (const store of ["quotes", "azur", "unregistered"] as const) {
      const html = renderPanel(authorized(store));
      const publicSummary = fixturePayload(store).publicSummary;
      const publicSection = html.slice(
        html.indexOf('data-section="public-summary"'),
        html.indexOf('data-section="missing-configuration"'),
      );

      expect(findPublicPaymentSettingsLeaks(publicSummary)).toEqual([]);
      expect(html).not.toMatch(SECRET_PATTERNS);
      for (const secret of operatorSecrets(store)) {
        expect(html, store).not.toContain(secret);
      }
      expect(publicSection).not.toContain("merchant");
      expect(publicSection).not.toContain("PAYMENTS_");
      expect(html).not.toMatch(/<button/i);
    }
  });

  it("uses sentence case, logical dimensions and rtl dir for Arabic without inventing Arabic chrome", () => {
    const en = renderPanel({ ...authorized("quotes"), locale: "en" });
    const ar = renderPanel({ ...authorized("quotes"), locale: "ar" });
    expect(en).toContain('lang="en"');
    expect(en).toContain('dir="ltr"');
    expect(ar).toContain('lang="ar"');
    expect(ar).toContain('dir="rtl"');
    expect(ar).toContain(STAFF_UI_COPY.ar.store);
    expect(ar).toContain(STAFF_UI_COPY.ar.reviewContextBranches);
    expect(ar).toContain(PAYMENT_READINESS_TRANSLATION_GAPS[0]);
    expect(ar).toMatch(/lang="en"[^>]*>Payment readiness/);
    const arAzur = renderPanel({ ...authorized("azur"), locale: "ar" });
    expect(arAzur).toContain('dir="ltr"');
    expect(arAzur).toMatch(/lang="en"[\s\S]*Configured in QOS/);
    expect(arAzur).toMatch(/lang="en"[\s\S]*Provider access not verified/);
    expect(arAzur).toContain(paymentReadinessCopy("en").legacyCheckoutAvailable);
    expect(arAzur).toContain(paymentReadinessCopy("en").unauthorizedBranch);
    expect(arAzur).not.toContain(PAYMENTS_READY);
    expect(en).not.toMatch(/text-transform:\s*uppercase/);
    expect(en).toContain("minmax(0, 1fr)");
    expect(en).toContain("max-width:100%");
  });

  it("covers the three adopted Quotes locations without treating local setup as live provider access", () => {
    const html = renderPanel({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload: quotesAdoptedPayload(),
    });
    const copy = paymentReadinessCopy("en");
    expect(html).toContain(CONFIGURED_IN_QOS);
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).toContain(NEXT_CHECK);
    expectNoLiveProviderImplication(html);
    for (const locationPublicId of QUOTES_ADOPTED_LOCATIONS) {
      const row = locationBlock(html, locationPublicId);
      expect(row).toContain(CONFIGURED_IN_QOS);
      expect(row).toContain(copy.checkoutAvailable);
      expect(row).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
      expect(row).toContain('data-qos-configured="true"');
      expect(row).toContain('data-checkout-available="true"');
      expect(row).toContain('data-provider-access-verified="false"');
    }
  });

  it("does not leak Quotes store, branch or checkout copy into Azur, or the reverse", () => {
    const quotes = renderPanel(authorized("quotes"));
    const azur = renderPanel(authorized("azur"));
    const quotesAgain = renderPanel(authorized("quotes"));

    expect(quotes).toContain("stf_quotes_e748d7fc");
    expect(quotes).toContain("loc_hbz-stadium_a02d8b1b");
    expect(quotes).not.toContain("stf_azur_08f83237");
    expect(quotes).not.toContain("loc_al-warqaa_a8e66638");

    expect(azur).toContain("stf_azur_08f83237");
    expect(azur).toContain("loc_al-warqaa_a8e66638");
    expect(azur).not.toContain("stf_quotes_e748d7fc");
    expect(azur).not.toContain("loc_hbz-stadium_a02d8b1b");
    expect(azur).not.toContain("loc_quotes_hbz");

    expect(quotesAgain).toContain("stf_quotes_e748d7fc");
    expect(quotesAgain).not.toContain("stf_azur_08f83237");
    expect(quotesAgain).not.toContain("loc_al-warqaa_a8e66638");
  });

  it("never infers verified provider access from a published manifest, merchant id or saved configuration", () => {
    const published = renderPanel({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload: publishedManifestNotReadyPayload(),
    });
    expect(published).toContain(QOS_STATES.published.label);
    expect(published).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(published).not.toContain(CONFIGURED_IN_QOS);
    expectNoLiveProviderImplication(published);

    const quotes = renderPanel(authorized("quotes"));
    expect(quotes).not.toContain("example-quotes-merchant-reference");
    expect(quotes).not.toContain("00000000-0000-4000-8000-000000000001");
    expect(quotes).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expectNoLiveProviderImplication(quotes);
  });
});

function copyMismatchBody() {
  return paymentReadinessCopy("en").mismatchBody;
}
