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

function renderPanel(props: PaymentReadinessPanelProps) {
  return renderToStaticMarkup(createElement(PaymentReadinessPanel, props));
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
    expect(html).toContain('data-provider-ready="true"');
    expect(html).toContain(copy.paymentsReady);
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
      expect(html).toMatch(/data-location="loc_example_unauthorized"[^>]*data-payments-ready="false"/);
    } else {
      expect(html).toContain('data-legacy-checkout-available="false"');
    }
    expect(html).toContain('data-section="public-summary"');
    expect(html).toContain('dir="ltr"');
  });

  it("renders the unregistered fixture as not ready with the approved unregistered message", () => {
    const html = renderPanel(authorized("unregistered"));
    const fixture = readStorefrontPaymentFixture("unregistered");
    expect(html).toContain(fixture.public.withPaymentsService.storefrontPublicId);
    expect(html).toContain('data-provider-ready="false"');
    expect(html).toContain(paymentReadinessCopy("en").paymentsNotReady);
    expect(html).toContain(QOS_STATES.inactive.label);
    expect(html).toContain(paymentReadinessCopy("en").unregisteredCheckout);
    expect(html).not.toContain('data-provider-ready="true"');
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
    expect(html).toContain('data-provider-ready="false"');
    expect(html).toContain(QOS_STATES.config_required.label);
    expect(html).toContain(QOS_STATES.published.label);
    expect(html).toContain("Published payment route unavailable");
    expect(html).not.toContain('data-provider-ready="true"');
    expect(html).not.toContain(QOS_STATES.verified.label);
    expect(html).not.toContain(paymentReadinessCopy("en").paymentsReady);
  });

  it("renders rollback as legacy checkout without Payments ready", () => {
    const html = renderPanel({
      selection: fixtureSelection("azur"),
      requestStatus: "authorized",
      payload: rollbackPayload("azur"),
    });
    const copy = paymentReadinessCopy("en");
    expect(html).toContain('data-provider-ready="false"');
    expect(html).toContain('data-legacy-checkout-available="true"');
    expect(html).toContain(copy.legacyCheckoutAvailable);
    expect(html).not.toContain('data-provider-ready="true"');
    expect(html).not.toContain(copy.paymentsReady);
  });

  it("renders incomplete Azur missing configuration as safe messages, not env names", () => {
    const html = renderPanel({
      selection: fixtureSelection("azur"),
      requestStatus: "authorized",
      payload: incompleteAzurPayload(),
    });
    const copy = paymentReadinessCopy("en");
    expect(html).toContain('data-provider-ready="false"');
    expect(html).toContain('data-location="loc_al-warqaa_a8e66638"');
    expect(html).toContain(copy.paymentsNotReady);
    expect(html).toContain("Merchant reference is missing.");
    expect(html).toContain("Merchant id is missing.");
    expect(html).toContain("Return URL is missing.");
    expect(html).toContain("Cancel URL is missing.");
    expect(html).not.toContain("PAYMENTS_AZUR_MERCHANT_REFERENCE");
    expect(html).not.toContain("PAYMENTS_AZUR_EVENT_MERCHANT_ID");
    expect(html).not.toContain("PAYMENTS_AZUR_RETURN_URL");
    expect(html).not.toContain("PAYMENTS_AZUR_CANCEL_URL");
    expect(html).not.toMatch(/PAYMENTS_|STRIPE_|CHECKOUT_/);
    expect(html).not.toContain('data-provider-ready="true"');
  });

  it("renders inconsistent Azur settings as not Payments ready", () => {
    const html = renderPanel({
      selection: fixtureSelection("azur"),
      requestStatus: "authorized",
      payload: inconsistentAzurPayload(),
    });
    expect(html).toContain('data-provider-ready="false"');
    expect(html).not.toContain('data-provider-ready="true"');
    expect(html).not.toMatch(/PAYMENTS_AZUR_/);
  });

  it("does not render Payments ready when public and admin registration disagree", () => {
    const html = renderPanel({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload: quotesPublicRegistrationDisagrees(),
    });
    const copy = paymentReadinessCopy("en");
    expect(html).toContain('data-provider-ready="false"');
    expect(html).not.toContain('data-provider-ready="true"');
    expect(html).not.toContain('data-payments-ready="true"');
    expect(html).not.toContain(copy.paymentsReady);
  });

  it("does not render Payments ready when public and admin configuration versions differ", () => {
    const html = renderPanel({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload: quotesConfigVersionsDiffer(),
    });
    const copy = paymentReadinessCopy("en");
    expect(html).toContain('data-provider-ready="false"');
    expect(html).not.toContain('data-provider-ready="true"');
    expect(html).not.toContain('data-payments-ready="true"');
    expect(html).not.toContain(copy.paymentsReady);
  });

  it("does not render Payments ready on the store or any branch when no methods are available", () => {
    const html = renderPanel({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload: quotesNoAvailableMethods(),
    });
    const copy = paymentReadinessCopy("en");
    expect(html).toContain('data-provider-ready="false"');
    expect(html).not.toContain('data-provider-ready="true"');
    expect(html).not.toContain('data-payments-ready="true"');
    expect(html).not.toContain(copy.paymentsReady);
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
    expect(arAzur).toContain(paymentReadinessCopy("en").paymentsReady);
    expect(arAzur).toContain(paymentReadinessCopy("en").legacyCheckoutAvailable);
    expect(arAzur).toContain(paymentReadinessCopy("en").unauthorizedBranch);
    expect(en).not.toMatch(/text-transform:\s*uppercase/);
    expect(en).toContain("minmax(0, 1fr)");
    expect(en).toContain("max-width:100%");
  });
});

function copyMismatchBody() {
  return paymentReadinessCopy("en").mismatchBody;
}
