import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { defaultCheckoutCopy } from "@/lib/payments-settings/contract";
import type { PaymentSetup } from "@/lib/payments-settings/setup";
import type { StaffLocale } from "@/lib/staff/locale";

import { paymentReadinessCopy } from "../payment-readiness/copy";
import { fixturePayload, fixtureSelection } from "../payment-readiness/fixtures";
import { RouteDetails, type Destinations } from "./RouteDetails";

const localeState = vi.hoisted(() => ({ locale: "en" as StaffLocale }));
vi.mock("@/components/staff/StaffLocaleProvider", () => ({
  useStaffLocale: () => ({ locale: localeState.locale, setLocale: () => undefined }),
}));

const CONFIGURED_IN_QOS = "Configured in QOS";
const PROVIDER_ACCESS_NOT_VERIFIED = "Provider access not verified";
const NEXT_CHECK =
  "Confirm provider authorization in the provider dashboard. Confirm delivery evidence in Payments Studio Event Monitor.";
const UNCONFIRMED =
  "Provider access not verified. Payments readiness is unconfirmed. Review the connection details for this store.";
const PAYMENTS_READY = "Payments ready";
const QUOTES_LOCATIONS = ["loc_quotes_al_ain_zoo", "loc_quotes_hbz", "loc_quotes_hct"] as const;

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

/** Same recorded binding overlay as scripts/verify-payment-setup.mjs. Local only. */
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

function urlsFor(data: PaymentSetup): Destinations {
  return {
    returnUrl: data.current.operator.returnUrl ?? "",
    cancelUrl: data.current.operator.cancelUrl ?? "",
  };
}

function renderRoute(data: PaymentSetup, locale: StaffLocale = "en") {
  localeState.locale = locale;
  return renderToStaticMarkup(
    createElement(RouteDetails, {
      selection: {
        tenantPublicId: data.current.scope.tenantPublicId,
        storefrontPublicId: data.storefrontPublicId,
      },
      data,
      urls: urlsFor(data),
      update: () => undefined,
      review: () => undefined,
      canReview: true,
    }),
  );
}

function locationBlock(html: string, locationPublicId: string) {
  const marker = `data-location="${locationPublicId}"`;
  const start = html.indexOf(marker);
  expect(start, locationPublicId).toBeGreaterThan(-1);
  const open = html.lastIndexOf("<li", start);
  const end = html.indexOf("</li>", start);
  return html.slice(open, end + 5);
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

describe("payment setup route details", () => {
  it("keeps missing binding, application mismatch and inbox signing unconfirmed", () => {
    for (const key of ["quotes", "azur"] as const) {
      const html = renderRoute(setup(key));
      expect(html).toContain(UNCONFIRMED);
      expect(html).toContain("Microsoft Entra · access unverified");
      expect(html).toContain("This does not check the provider’s live status.");
      expect(html).toContain("Ask the operator to confirm the provider account in Payments Studio.");
      expect(html).toContain("Ask the operator to verify the Payments application and redirect.");
      expect(html).toContain("Configure the signing key for the shared inbox.");
      expect(html).toContain("Needs configuration");
      expect(html).toContain("Unconfirmed");
      expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
      expect(html).not.toContain(CONFIGURED_IN_QOS);
      expect(html).not.toContain('data-payment-readiness="true"');
      expectNoLiveCheckImplication(html);
    }
  });

  it("shows Quotes local configuration, checkout availability and unverified provider access for all three locations", () => {
    const html = renderRoute(recordedSetup("quotes"));
    const copy = paymentReadinessCopy("en");
    expect(html).toContain('data-payment-readiness="true"');
    expect(html).toContain(CONFIGURED_IN_QOS);
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).toContain(NEXT_CHECK);
    expect(html).toContain("Microsoft Entra · access unverified");
    expect(html).toContain('data-qos-configured="true"');
    expect(html).toContain('data-provider-access-verified="false"');
    expectNoLiveCheckImplication(html);
    for (const locationPublicId of QUOTES_LOCATIONS) {
      const row = locationBlock(html, locationPublicId);
      expect(row).toContain(CONFIGURED_IN_QOS);
      expect(row).toContain(copy.checkoutAvailable);
      expect(row).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
      expect(row).toContain('data-qos-configured="true"');
      expect(row).toContain('data-checkout-available="true"');
      expect(row).toContain('data-provider-access-verified="false"');
      expect(row).not.toContain(PAYMENTS_READY);
    }
  });

  it("shows Al Warqaa as locally configured while the unauthorized Azur location stays legacy", () => {
    const html = renderRoute(recordedSetup("azur"));
    const copy = paymentReadinessCopy("en");
    expect(html).toContain(CONFIGURED_IN_QOS);
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).toContain(NEXT_CHECK);
    expectNoLiveCheckImplication(html);

    const warqaa = locationBlock(html, "loc_al-warqaa_a8e66638");
    expect(warqaa).toContain(CONFIGURED_IN_QOS);
    expect(warqaa).toContain(copy.checkoutAvailable);
    expect(warqaa).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(warqaa).toContain('data-qos-configured="true"');
    expect(warqaa).toContain('data-checkout-available="true"');
    expect(warqaa).toContain('data-branch-authorized="true"');

    const unauthorized = locationBlock(html, "loc_example_unauthorized");
    expect(unauthorized).toContain(copy.legacyCheckoutAvailable);
    expect(unauthorized).toContain(copy.unauthorizedBranch);
    expect(unauthorized).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(unauthorized).not.toContain(CONFIGURED_IN_QOS);
    expect(unauthorized).toContain('data-qos-configured="false"');
    expect(unauthorized).toContain('data-branch-authorized="false"');
  });

  it("does not leak Quotes drafts, URLs or preview content into Azur, or the reverse", () => {
    const quotes = recordedSetup("quotes");
    const azur = recordedSetup("azur");
    quotes.draft = {
      tenant: quotes.current.tenant,
      draftRevision: 1,
      configVersion: 1,
    };
    quotes.current.tenant.checkoutCopy.overrides = {
      "action.continueToPayment": { en: "Pay at Quotes" },
    };
    azur.current.tenant.checkoutCopy.overrides = {
      "action.continueToPayment": { en: "Pay at Azur Café" },
    };

    const quotesHtml = renderRoute(quotes);
    const azurHtml = renderRoute(azur);
    const quotesAgain = renderRoute(quotes);

    expect(quotesHtml).toContain("stf_quotes_e748d7fc");
    expect(quotesHtml).toContain("loc_quotes_al_ain_zoo");
    expect(quotesHtml).toContain("quotes.dev.qosapp.com");
    expect(quotesHtml).not.toContain("stf_azur_08f83237");
    expect(quotesHtml).not.toContain("loc_al-warqaa_a8e66638");
    expect(quotesHtml).not.toContain("azur.dev.qosapp.com");

    expect(azurHtml).toContain("stf_azur_08f83237");
    expect(azurHtml).toContain("loc_al-warqaa_a8e66638");
    expect(azurHtml).not.toContain("stf_quotes_e748d7fc");
    expect(azurHtml).not.toContain("loc_quotes_al_ain_zoo");
    expect(azurHtml).not.toContain("loc_quotes_hbz");
    expect(azurHtml).not.toContain("loc_quotes_hct");
    expect(azurHtml).not.toContain("quotes.dev.qosapp.com");
    expect(azurHtml).not.toContain("Pay at Quotes");

    expect(quotesAgain).toContain("stf_quotes_e748d7fc");
    expect(quotesAgain).not.toContain("stf_azur_08f83237");
    expect(quotesAgain).not.toContain("loc_al-warqaa_a8e66638");
    expect(quotesAgain).not.toContain("Pay at Azur Café");
  });

  it("keeps a rollback preview locally distinct: legacy checkout may be available while Payments stays unverified", () => {
    const data = recordedSetup("azur");
    data.current.operator.processingOwner = "legacy_qos";
    data.current.operator.pilotEnabled = false;
    data.publicPreview = {
      ...data.publicPreview,
      locations: data.publicPreview.locations.map((location) => ({
        ...location,
        processingOwner: "legacy_qos",
        checkoutAvailable: true,
      })),
    };
    const html = renderRoute(data);
    const copy = paymentReadinessCopy("en");
    expect(html).toContain(copy.legacyCheckoutAvailable);
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).not.toContain(CONFIGURED_IN_QOS);
    expect(html).toContain('data-qos-configured="false"');
    expectNoLiveCheckImplication(html);
  });

  it("renders new setup copy as English fallback in Arabic without inventing Arabic", () => {
    const html = renderRoute(recordedSetup("azur"), "ar");
    expect(html).toContain('lang="ar"');
    expect(html).toContain('dir="rtl"');
    expect(html).toMatch(/lang="en"[\s\S]*Configured in QOS/);
    expect(html).toMatch(/lang="en"[\s\S]*Provider access not verified/);
    expect(html).toContain(NEXT_CHECK);
    expect(html).not.toContain(PAYMENTS_READY);
  });

  it.each(["binding", "provider", "application", "inbox"] as const)(
    "keeps a recorded setup with missing %s unconfirmed and hides the readiness panel",
    (gap) => {
      const html = renderRoute(withConnectionGap(recordedSetup("quotes"), gap));
      expect(html).toContain(UNCONFIRMED);
      expect(html).not.toContain('data-payment-readiness="true"');
      expect(html).not.toContain(CONFIGURED_IN_QOS);
      expectNoLiveCheckImplication(html);
    },
  );

  it("does not treat a recorded application id, binding version or saved key as live provider access", () => {
    const html = renderRoute(recordedSetup("quotes"));
    expect(html).toContain("Fixture application");
    expect(html).toContain("Version 2");
    expect(html).toContain("Configured");
    expect(html).toContain(PROVIDER_ACCESS_NOT_VERIFIED);
    expect(html).toContain('data-provider-access-verified="false"');
    expectNoLiveCheckImplication(html);
  });
});

describe("payment setup selection isolation", () => {
  it("does not render a Quotes route for an Azur selection", () => {
    localeState.locale = "en";
    const quotes = recordedSetup("quotes");
    const html = renderToStaticMarkup(
      createElement(RouteDetails, {
        selection: fixtureSelection("azur"),
        data: quotes,
        urls: urlsFor(quotes),
        update: () => undefined,
        review: () => undefined,
        canReview: true,
      }),
    );
    expect(html).toContain('data-panel-state="mismatch"');
    expect(html).not.toContain("stf_quotes_e748d7fc");
    expect(html).not.toContain("loc_quotes_hbz");
    expectNoLiveCheckImplication(html);
  });
});
