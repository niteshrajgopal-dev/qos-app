import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { defaultCheckoutCopy } from "@/lib/payments-settings/contract";
import type { PaymentSetup } from "@/lib/payments-settings/setup";
import type { StaffLocale } from "@/lib/staff/locale";

import { paymentReadinessCopy } from "../payment-readiness/copy";
import {
  fixturePayload,
  fixtureSelection,
  incompleteAzurPayload,
  rollbackPayload,
} from "../payment-readiness/fixtures";
import type { PaymentReadinessAuthorizedPayload, PaymentReadinessSelection } from "../payment-readiness/types";
import { SetupPreview, type SetupPreviewResult } from "./SetupPreview";

const CONFIGURED_IN_QOS = "Configured in QOS";
const PROVIDER_ACCESS_NOT_VERIFIED = "Provider access not verified";
const NEXT_CHECK =
  "Confirm provider authorization in the provider dashboard. Confirm delivery evidence in Payments Studio Event Monitor.";
const UNCONFIRMED =
  "Provider access not verified. Payments readiness is unconfirmed. Review the connection details for this store.";
const PAYMENTS_READY = "Payments ready";
const QUOTES_LOCATIONS = ["loc_quotes_al_ain_zoo", "loc_quotes_hbz", "loc_quotes_hct"] as const;
const AZUR_WARQAA = "loc_al-warqaa_a8e66638";
const AZUR_UNAUTHORIZED = "loc_example_unauthorized";

function setup(key: "azur" | "quotes" | "unregistered"): PaymentSetup {
  const { document: current, publicSummary } = structuredClone(fixturePayload(key));
  const entries = defaultCheckoutCopy();
  return {
    kind: "setup",
    current,
    draft: null,
    storefrontPublicId: current.scope.storefrontPublicId,
    history: { draft: null, design: null, route: null },
    publicPreview: publicSummary,
    connection: {
      applicationId: null,
      serviceName: null,
      serviceIdentity: null,
      inboxPath: "/api/webhooks/payments",
      inboxConfigured: false,
      applicationMatches: false,
      bindingVersion: null,
    },
    defaults: {
      branding: publicSummary.branding,
      button: entries["action.continueToPayment"],
      confirmation: entries["status.succeeded.title"],
    },
  };
}

function recordedSetup(key: "quotes" | "azur"): PaymentSetup {
  const data = setup(key);
  data.current.operator.providerAccountId =
    key === "quotes" ? "00000000-0000-4000-8000-000000000011" : "00000000-0000-4000-8000-000000000012";
  data.connection = {
    ...data.connection,
    inboxConfigured: true,
    applicationMatches: true,
    bindingVersion: 2,
    serviceName: "qos-sandbox",
    applicationId: "Fixture application",
  };
  if (key === "quotes") {
    data.current.scope.authorizedBranches = { mode: "listed", locationPublicIds: [...QUOTES_LOCATIONS] };
    data.publicPreview = {
      ...data.publicPreview,
      locations: QUOTES_LOCATIONS.map((locationPublicId) => ({
        locationPublicId,
        processingOwner: "payments_service",
        checkoutAvailable: true,
      })),
    };
  }
  return data;
}

function withPayload(data: PaymentSetup, payload: PaymentReadinessAuthorizedPayload): PaymentSetup {
  return {
    ...data,
    current: payload.document,
    publicPreview: payload.publicSummary,
    storefrontPublicId: payload.document.scope.storefrontPublicId,
  };
}

function previewResult(
  data: PaymentSetup,
  action: SetupPreviewResult["action"],
  extra: Partial<SetupPreviewResult> = {},
): SetupPreviewResult {
  const proposedOwner =
    extra.proposedOwner ??
    (action === "rollback" ? "legacy_qos" : action === "activate" ? "payments_service" : data.current.operator.processingOwner);
  return {
    action,
    issues: extra.issues ?? [],
    currentOwner: extra.currentOwner ?? data.current.operator.processingOwner,
    proposedOwner,
    manifest: extra.manifest ?? { configVersion: (data.publicPreview.configVersion ?? 0) + 1 },
  };
}

function renderPreview(
  data: PaymentSetup,
  result: SetupPreviewResult,
  options: {
    selection?: PaymentReadinessSelection;
    locale?: StaffLocale;
    storeName?: string;
    branchName?: string;
    locationPublicId?: string;
  } = {},
) {
  const azur = data.storefrontPublicId.startsWith("stf_azur");
  return renderToStaticMarkup(
    createElement(SetupPreview, {
      selection: options.selection ?? {
        tenantPublicId: data.current.scope.tenantPublicId,
        storefrontPublicId: data.storefrontPublicId,
      },
      data,
      result,
      storeName: options.storeName ?? (azur ? "Azur Café" : "Quotes"),
      branchName: options.branchName ?? (azur ? "Al Warqaa" : "Al Ain Zoo"),
      locationPublicId: options.locationPublicId ?? (azur ? AZUR_WARQAA : QUOTES_LOCATIONS[0]),
      locale: options.locale ?? "en",
    }),
  );
}

function mixedQuotesSetup() {
  const data = recordedSetup("quotes");
  data.publicPreview = {
    ...data.publicPreview,
    locations: QUOTES_LOCATIONS.map((locationPublicId) => ({
      locationPublicId,
      processingOwner: "payments_service" as const,
      checkoutAvailable: locationPublicId !== "loc_quotes_hbz",
    })),
  };
  return data;
}

function withConnectionGap(
  data: PaymentSetup,
  gap: "binding" | "provider" | "application" | "inbox",
): PaymentSetup {
  const next = structuredClone(data);
  if (gap === "binding") next.connection.bindingVersion = null;
  if (gap === "provider") next.current.operator.providerAccountId = null;
  if (gap === "application") next.connection.applicationMatches = false;
  if (gap === "inbox") next.connection.inboxConfigured = false;
  return next;
}

function previewStatus(html: string) {
  const start = html.indexOf("data-preview=");
  expect(start).toBeGreaterThan(-1);
  const details = html.indexOf("<details", start);
  return html.slice(start, details === -1 ? html.length : details);
}

function expectNoLiveCheckImplication(html: string) {
  expect(html).not.toContain(PAYMENTS_READY);
  expect(html).not.toContain('data-provider-ready="true"');
  expect(html).not.toContain('data-payments-ready="true"');
  expect(html).not.toContain('data-icon="shield-check"');
  expect(html).not.toContain('data-provider-access-verified="true"');
  expect(html).not.toContain('aria-label="Verified"');
  expect(html).not.toContain('aria-label="Payments ready"');
}

function expectCurrentRouteSignals(status: string, copy: ReturnType<typeof paymentReadinessCopy>, kind: "payments" | "legacy" | "unavailable") {
  expect(status).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
  expect(status).toContain('data-provider-access-verified="false"');
  expect(status).toContain('data-signal="qos-configuration"');
  expect(status).toContain('data-signal="checkout-availability"');
  expect(status).toContain('data-signal="provider-access"');
  if (kind === "payments") {
    expect(status).toContain(CONFIGURED_IN_QOS);
    expect(status).toContain(copy.checkoutAvailable);
    expect(status).toContain('data-qos-configured="true"');
    expect(status).toContain('data-checkout-available="true"');
    expect(status).not.toContain(copy.legacyCheckoutAvailable);
  } else if (kind === "legacy") {
    expect(status).toContain(copy.legacyCheckoutAvailable);
    expect(status).toContain('data-legacy-checkout-available="true"');
    expect(status).toContain('data-checkout-available="true"');
    expect(status).not.toContain(CONFIGURED_IN_QOS);
    expect(status).toContain('data-qos-configured="false"');
  } else {
    expect(status).not.toContain(CONFIGURED_IN_QOS);
    expect(status).toContain('data-qos-configured="false"');
    expect(status).toContain('data-checkout-available="false"');
    expect(status).not.toContain(copy.checkoutAvailable);
  }
  expectNoLiveCheckImplication(status);
}

describe("setup preview current-route signals", () => {
  it.each(["check", "rollback", "activate"] as const)(
    "shows Quotes local configuration, current checkout availability and unverified provider access on %s preview",
    (action) => {
      const data = recordedSetup("quotes");
      const html = renderPreview(data, previewResult(data, action));
      const status = previewStatus(html);
      const copy = paymentReadinessCopy("en");
      expectCurrentRouteSignals(status, copy, "payments");
      expect(status).toContain(NEXT_CHECK);
    },
  );

  it.each(["check", "rollback", "activate"] as const)(
    "shows Azur Al Warqaa current availability separately from unverified provider access on %s preview",
    (action) => {
      const data = recordedSetup("azur");
      const html = renderPreview(data, previewResult(data, action));
      const status = previewStatus(html);
      const copy = paymentReadinessCopy("en");
      expect(status).toContain(CONFIGURED_IN_QOS);
      expect(status).toContain(copy.checkoutAvailable);
      // Al Warqaa is the selected authorized branch. Legacy availability on
      // loc_example_unauthorized must not appear in this preview.
      expect(status).not.toContain(copy.legacyCheckoutAvailable);
      expect(status).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
      expect(status).toContain('data-signal="checkout-availability"');
      expect(status).toContain(`data-location="${AZUR_WARQAA}"`);
      expectNoLiveCheckImplication(status);
    },
  );

  it("does not derive checkout availability from a proposed rollback manifest or successful local checks", () => {
    const data = recordedSetup("quotes");
    const proposed = {
      configVersion: 99,
      storefrontPublicId: data.storefrontPublicId,
      locations: data.publicPreview.locations.map((location) => ({
        ...location,
        processingOwner: "legacy_qos" as const,
        checkoutAvailable: false,
      })),
    };
    const html = renderPreview(
      data,
      previewResult(data, "rollback", { proposedOwner: "legacy_qos", manifest: proposed }),
    );
    const status = previewStatus(html);
    const copy = paymentReadinessCopy("en");
    expectCurrentRouteSignals(status, copy, "payments");
    // Proposed JSON lives in <pre> and is HTML-escaped by renderToStaticMarkup.
    // Decode it so this still proves the preview rendered the proposed false
    // availability without using that payload for the current-route signals.
    expect(html.replaceAll("&quot;", '"')).toMatch(/"checkoutAvailable": false/);
    expect(status).not.toContain(copy.legacyCheckoutAvailable);
  });

  it("keeps switch-back after simulated rollback on legacy checkout availability, not the proposed Payments route", () => {
    const quotes = withPayload(recordedSetup("quotes"), rollbackPayload("quotes"));
    const activation = previewResult(quotes, "activate", { proposedOwner: "payments_service" });
    // rolledBackToLegacy keeps loc_quotes_hbz, not the adopted Al Ain Zoo overlay.
    const html = renderPreview(quotes, activation, {
      locationPublicId: "loc_quotes_hbz",
      branchName: "HBZ",
    });
    const status = previewStatus(html);
    const copy = paymentReadinessCopy("en");
    expectCurrentRouteSignals(status, copy, "legacy");
    // `Available` is a substring of `Legacy checkout available`. Bound the
    // payments badge so switch-back cannot pass on the legacy label alone.
    expect(status).not.toContain(`>${copy.checkoutAvailable}<`);
  });

  it("does not leak Quotes preview signals into Azur, or the reverse, across a switch in both directions", () => {
    const quotes = recordedSetup("quotes");
    const azur = recordedSetup("azur");
    const quotesHtml = renderPreview(quotes, previewResult(quotes, "check"), { storeName: "Quotes", branchName: "Al Ain Zoo" });
    const azurHtml = renderPreview(azur, previewResult(azur, "check"), { storeName: "Azur Café", branchName: "Al Warqaa" });
    const quotesAgain = renderPreview(quotes, previewResult(quotes, "check"), { storeName: "Quotes", branchName: "Al Ain Zoo" });

    const quotesStatus = previewStatus(quotesHtml);
    const azurStatus = previewStatus(azurHtml);
    const quotesAgainStatus = previewStatus(quotesAgain);

    expect(quotesStatus).toContain("Quotes");
    expect(quotesStatus).toContain("Al Ain Zoo");
    expect(quotesStatus).not.toContain("Azur Café");
    expect(quotesStatus).not.toContain("Al Warqaa");
    expect(quotesStatus).not.toContain("stf_azur_08f83237");

    expect(azurStatus).toContain("Azur Café");
    expect(azurStatus).toContain("Al Warqaa");
    expect(azurStatus).not.toContain("Pay at Quotes");
    expect(azurStatus).not.toContain("Al Ain Zoo");
    expect(azurStatus).not.toContain("stf_quotes_e748d7fc");

    expect(quotesAgainStatus).toContain("Quotes");
    expect(quotesAgainStatus).not.toContain("Azur Café");
    expectCurrentRouteSignals(quotesStatus, paymentReadinessCopy("en"), "payments");
    expect(azurStatus).toContain(CONFIGURED_IN_QOS);
    expect(azurStatus).toContain(paymentReadinessCopy("en").checkoutAvailable);
    expect(azurStatus).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
  });

  it("does not treat a stale mismatched selection as current checkout availability", () => {
    const quotes = recordedSetup("quotes");
    const html = renderPreview(quotes, previewResult(quotes, "check"), {
      selection: fixtureSelection("azur"),
    });
    const status = previewStatus(html);
    expect(status).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(status).not.toContain(CONFIGURED_IN_QOS);
    expect(status).not.toContain(paymentReadinessCopy("en").checkoutAvailable);
    expect(status).not.toContain("stf_quotes_e748d7fc");
    expect(status).toContain('data-panel-state="mismatch"');
    expectNoLiveCheckImplication(status);
  });

  it("keeps revoked-style unconfirmed access from showing current checkout as verified", () => {
    const data = recordedSetup("quotes");
    data.connection = {
      ...data.connection,
      inboxConfigured: false,
      applicationMatches: false,
      bindingVersion: null,
      applicationId: null,
    };
    data.current.operator.providerAccountId = null;
    const html = renderPreview(data, previewResult(data, "check", { issues: ["Configure the signed Payments inbox."] }));
    const status = previewStatus(html);
    const copy = paymentReadinessCopy("en");
    expect(status).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(status).toContain("Configure the signed Payments inbox.");
    expect(status).not.toContain("Local checks passed");
    expect(status).toContain(copy.checkoutAvailable);
    expect(status).not.toContain('data-provider-access-verified="true"');
    expectNoLiveCheckImplication(status);
  });

  it("shows missing Azur configuration as unavailable checkout, not as a live provider check", () => {
    const data = withPayload(recordedSetup("azur"), incompleteAzurPayload());
    const html = renderPreview(data, previewResult(data, "check"));
    const status = previewStatus(html);
    const copy = paymentReadinessCopy("en");
    expect(status).toContain(copy.paymentsNotReady);
    // Incomplete Al Warqaa is payments_service with checkoutAvailable false.
    // Do not inherit legacy availability from the unauthorized Azur location.
    expect(status).not.toContain(copy.legacyCheckoutAvailable);
    expect(status).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(status).not.toContain(CONFIGURED_IN_QOS);
    expect(status).not.toContain("PAYMENTS_AZUR_MERCHANT_REFERENCE");
    expectNoLiveCheckImplication(status);
  });

  it("renders preview copy as English fallback in Arabic without inventing Arabic", () => {
    const html = renderPreview(recordedSetup("quotes"), previewResult(recordedSetup("quotes"), "check"), { locale: "ar" });
    const status = previewStatus(html);
    expect(status).toMatch(/lang="en"[\s\S]*Configured in QOS/);
    expect(status).toMatch(/lang="en"[\s\S]*Available/);
    expect(status).toMatch(/lang="en"[\s\S]*Provider access not verified/);
    expect(status).toContain(NEXT_CHECK);
    expect(status).toMatch(/lang="en"[\s\S]*provider dashboard/);
    expect(status).toMatch(/lang="en"[\s\S]*Event Monitor/);
    expect(status).not.toContain(PAYMENTS_READY);
  });

  it("resolves mixed Quotes branch availability from the selected authorized location only", () => {
    const data = mixedQuotesSetup();
    const copy = paymentReadinessCopy("en");
    const zoo = previewStatus(renderPreview(data, previewResult(data, "check"), {
      locationPublicId: "loc_quotes_al_ain_zoo",
      branchName: "Al Ain Zoo",
    }));
    const hbz = previewStatus(renderPreview(data, previewResult(data, "check"), {
      locationPublicId: "loc_quotes_hbz",
      branchName: "HBZ",
    }));

    expect(zoo).toContain(`data-location="loc_quotes_al_ain_zoo"`);
    expectCurrentRouteSignals(zoo, copy, "payments");
    expect(zoo).not.toContain("loc_quotes_hbz");

    expect(hbz).toContain(`data-location="loc_quotes_hbz"`);
    expect(hbz).toContain(copy.paymentsNotReady);
    expect(hbz).toContain('data-checkout-available="false"');
    expect(hbz).toContain('data-qos-configured="false"');
    expect(hbz).not.toContain(`>${copy.checkoutAvailable}<`);
    expect(hbz).not.toContain(copy.legacyCheckoutAvailable);
    expect(hbz).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expectNoLiveCheckImplication(hbz);
  });

  it.each(["binding", "provider", "application", "inbox"] as const)(
    "keeps missing %s as unconfirmed while preserving selected-branch checkout availability",
    (gap) => {
      const data = withConnectionGap(recordedSetup("quotes"), gap);
      const html = renderPreview(data, previewResult(data, "check"), { locationPublicId: "loc_quotes_al_ain_zoo" });
      const status = previewStatus(html);
      const copy = paymentReadinessCopy("en");
      expect(status).toContain(UNCONFIRMED);
      expect(status).toContain('data-connection-unconfirmed="true"');
      // Unconfirmed connection is not local QOS configuration.
      expect(status).not.toContain(CONFIGURED_IN_QOS);
      expect(status).not.toContain('data-qos-configured="true"');
      expect(status).toContain('data-qos-configured="false"');
      expect(status).toContain(copy.checkoutAvailable);
      expect(status).toContain('data-checkout-available="true"');
      expect(status).toContain(`data-location="loc_quotes_al_ain_zoo"`);
      expect(status).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
      expect(status).not.toContain('data-provider-access-verified="true"');
      expectNoLiveCheckImplication(status);
    },
  );

  it("does not treat an unauthorized Azur location as current checkout availability", () => {
    const data = recordedSetup("azur");
    const html = renderPreview(data, previewResult(data, "check"), {
      locationPublicId: AZUR_UNAUTHORIZED,
      branchName: "Outside scope",
    });
    const status = previewStatus(html);
    const copy = paymentReadinessCopy("en");
    expect(status).toContain(copy.unauthorizedBranch);
    expect(status).toContain(`data-location="${AZUR_UNAUTHORIZED}"`);
    expect(status).toContain('data-branch-authorized="false"');
    expect(status).not.toContain(CONFIGURED_IN_QOS);
    // Unauthorized selection must not inherit Payments or legacy checkout.
    expect(status).not.toContain(`>${copy.checkoutAvailable}<`);
    expect(status).not.toContain(copy.legacyCheckoutAvailable);
    expect(status).not.toContain('data-checkout-available="true"');
    expect(status).not.toContain('data-legacy-checkout-available="true"');
    expect(status).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expectNoLiveCheckImplication(status);
  });

  it("updates preview checkout availability when switching Quotes branches", () => {
    const data = mixedQuotesSetup();
    const copy = paymentReadinessCopy("en");
    const zoo = previewStatus(renderPreview(data, previewResult(data, "check"), {
      locationPublicId: "loc_quotes_al_ain_zoo",
      branchName: "Al Ain Zoo",
    }));
    const hbz = previewStatus(renderPreview(data, previewResult(data, "check"), {
      locationPublicId: "loc_quotes_hbz",
      branchName: "HBZ",
    }));
    const zooAgain = previewStatus(renderPreview(data, previewResult(data, "check"), {
      locationPublicId: "loc_quotes_al_ain_zoo",
      branchName: "Al Ain Zoo",
    }));

    expect(zoo).toContain("Al Ain Zoo");
    expect(zoo).toContain(`data-location="loc_quotes_al_ain_zoo"`);
    expectCurrentRouteSignals(zoo, copy, "payments");

    expect(hbz).toContain("HBZ");
    expect(hbz).toContain(`data-location="loc_quotes_hbz"`);
    expect(hbz).toContain(copy.paymentsNotReady);
    expect(hbz).not.toContain("Al Ain Zoo");
    expect(hbz).not.toContain(`data-location="loc_quotes_al_ain_zoo"`);

    expect(zooAgain).toContain(`data-location="loc_quotes_al_ain_zoo"`);
    expectCurrentRouteSignals(zooAgain, copy, "payments");
    expect(zooAgain).not.toContain(copy.paymentsNotReady);
  });
});
