import { describe, expect, it } from "vitest";

import { findPublicPaymentSettingsLeaks } from "@/lib/payments-settings/contract";

import {
  fixturePayload,
  fixtureSelection,
  incompleteAzurPayload,
  inconsistentAzurPayload,
  publishedManifestNotReadyPayload,
  readStorefrontPaymentFixture,
  rollbackPayload,
} from "./fixtures";
import { isProviderReady, resolvePaymentReadinessView, toApprovedPublicSummary } from "./resolve-view";
import type { PaymentReadinessAuthorizedPayload, PaymentReadinessPanelProps } from "./types";

function authorized(
  store: "quotes" | "azur" | "unregistered",
  overrides: Partial<PaymentReadinessPanelProps> = {},
): PaymentReadinessPanelProps {
  return {
    selection: fixtureSelection(store),
    requestStatus: "authorized",
    payload: fixturePayload(store),
    ...overrides,
  };
}

/** Clones Quotes: public registration disagrees with the admin document. */
function quotesPublicRegistrationDisagrees(): PaymentReadinessAuthorizedPayload {
  const payload = fixturePayload("quotes");
  return {
    document: structuredClone(payload.document),
    publicSummary: { ...structuredClone(payload.publicSummary), registration: "unregistered" },
  };
}

/** Clones Quotes: admin configVersion disagrees with the public summary. */
function quotesConfigVersionsDiffer(): PaymentReadinessAuthorizedPayload {
  const payload = fixturePayload("quotes");
  return {
    document: { ...structuredClone(payload.document), configVersion: payload.document.configVersion + 1 },
    publicSummary: structuredClone(payload.publicSummary),
  };
}

/** Clones Quotes: no public available methods; authorized Payments branches remain. */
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

describe("resolvePaymentReadinessView", () => {
  it.each(["quotes", "azur"] as const)("summarises the %s fixture without treating the tenant state as readiness", (store) => {
    const view = resolvePaymentReadinessView(authorized(store));
    expect(view.kind).toBe("summary");
    if (view.kind !== "summary") {
      return;
    }
    const fixture = readStorefrontPaymentFixture(store);
    expect(view.storefrontPublicId).toBe(fixture.public.withPaymentsService.storefrontPublicId);
    expect(view.environment).toBe("sandbox");
    expect(view.currencyCode).toBe("AED");
    expect(view.methods.map((method) => method.method)).toEqual(
      fixture.public.withPaymentsService.paymentMethods.available.map((method) => method.method),
    );
    expect(view.locations).toEqual(
      fixture.public.withPaymentsService.locations.map((location) => {
        const authorized =
          fixture.tenantAdmin.read.current.scope.authorizedBranches.mode === "any_bound_branch" ||
          fixture.tenantAdmin.read.current.scope.authorizedBranches.locationPublicIds.includes(
            location.locationPublicId,
          );
        return {
          locationPublicId: location.locationPublicId,
          processingOwner: location.processingOwner,
          checkoutAvailable: location.checkoutAvailable,
          authorized,
          paymentsReady:
            authorized && location.processingOwner === "payments_service" && location.checkoutAvailable,
        };
      }),
    );
    expect(view.providerReady).toBe(true);
    expect(view.legacyCheckoutAvailable).toBe(store === "azur");
    expect(view.tenantSettingsState).toBe("default");
    expect(view.configVersion).toBe(0);
    expect(view.methods.every((method) => method.method !== "apple_pay" && method.method !== "google_pay")).toBe(true);
  });

  it("does not treat Azur's unauthorized legacy branch as Payments ready", () => {
    const view = resolvePaymentReadinessView(authorized("azur"));
    expect(view.kind).toBe("summary");
    if (view.kind !== "summary") {
      return;
    }
    const unauthorized = view.locations.find((location) => location.locationPublicId === "loc_example_unauthorized");
    expect(unauthorized).toMatchObject({
      processingOwner: "legacy_qos",
      checkoutAvailable: true,
      authorized: false,
    });
    expect(view.providerReady).toBe(true);
    expect(view.legacyCheckoutAvailable).toBe(true);
    const paymentsLocations = view.locations.filter((location) => location.processingOwner === "payments_service");
    expect(paymentsLocations.every((location) => location.authorized)).toBe(true);
  });

  it("does not treat a rollback to legacy checkout as Payments ready", () => {
    for (const store of ["quotes", "azur"] as const) {
      const payload = rollbackPayload(store);
      expect(payload.publicSummary.locations.every((location) => location.processingOwner === "legacy_qos")).toBe(true);
      expect(payload.publicSummary.locations.every((location) => location.checkoutAvailable)).toBe(true);
      expect(isProviderReady(payload)).toBe(false);
      const view = resolvePaymentReadinessView({
        selection: fixtureSelection(store),
        requestStatus: "authorized",
        payload,
      });
      expect(view.kind).toBe("summary");
      if (view.kind !== "summary") {
        continue;
      }
      expect(view.providerReady).toBe(false);
      expect(view.legacyCheckoutAvailable).toBe(true);
    }
  });

  it("does not treat an unavailable authorized Azur branch as Payments ready", () => {
    const payload = incompleteAzurPayload();
    const authorizedBranch = payload.publicSummary.locations.find(
      (location) => location.locationPublicId === "loc_al-warqaa_a8e66638",
    );
    expect(authorizedBranch).toMatchObject({
      processingOwner: "payments_service",
      checkoutAvailable: false,
    });
    expect(isProviderReady(payload)).toBe(false);
    const view = resolvePaymentReadinessView({
      selection: fixtureSelection("azur"),
      requestStatus: "authorized",
      payload,
    });
    expect(view.kind).toBe("summary");
    if (view.kind !== "summary") {
      return;
    }
    expect(view.providerReady).toBe(false);
  });

  it("does not treat inconsistent Azur settings as Payments ready", () => {
    const payload = inconsistentAzurPayload();
    expect(payload.document.operator.configurationComplete).toBe(false);
    expect(
      payload.publicSummary.locations.some(
        (location) => location.processingOwner === "payments_service" && location.checkoutAvailable,
      ),
    ).toBe(true);
    expect(isProviderReady(payload)).toBe(false);
    const view = resolvePaymentReadinessView({
      selection: fixtureSelection("azur"),
      requestStatus: "authorized",
      payload,
    });
    expect(view.kind).toBe("summary");
    if (view.kind !== "summary") {
      return;
    }
    expect(view.providerReady).toBe(false);
  });

  it("replaces Azur env names with safe administrator messages", () => {
    const payload = incompleteAzurPayload();
    expect(payload.document.operator.missingConfiguration).toEqual([
      "PAYMENTS_AZUR_MERCHANT_REFERENCE",
      "PAYMENTS_AZUR_EVENT_MERCHANT_ID",
      "PAYMENTS_AZUR_RETURN_URL",
      "PAYMENTS_AZUR_CANCEL_URL",
    ]);
    const view = resolvePaymentReadinessView({
      selection: fixtureSelection("azur"),
      requestStatus: "authorized",
      payload,
    });
    expect(view.kind).toBe("summary");
    if (view.kind !== "summary") {
      return;
    }
    expect(view.missingConfiguration).toEqual([
      "Merchant reference is missing.",
      "Merchant id is missing.",
      "Return URL is missing.",
      "Cancel URL is missing.",
    ]);
    expect(JSON.stringify(view.missingConfiguration)).not.toMatch(/PAYMENTS_|STRIPE_|CHECKOUT_/);
  });

  it("does not treat public vs admin registration disagreement as Payments ready", () => {
    const payload = quotesPublicRegistrationDisagrees();
    expect(payload.document.operator.registration).toBe("registered");
    expect(payload.publicSummary.registration).toBe("unregistered");
    expect(isProviderReady(payload)).toBe(false);
    const view = resolvePaymentReadinessView({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload,
    });
    expect(view.kind).toBe("summary");
    if (view.kind !== "summary") {
      return;
    }
    expect(view.providerReady).toBe(false);
    expect(view.locations.every((location) => location.paymentsReady === false)).toBe(true);
  });

  it("does not treat disagreeing public vs admin configuration versions as Payments ready", () => {
    const payload = quotesConfigVersionsDiffer();
    expect(payload.document.configVersion).not.toBe(payload.publicSummary.configVersion);
    expect(isProviderReady(payload)).toBe(false);
    const view = resolvePaymentReadinessView({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload,
    });
    expect(view.kind).toBe("summary");
    if (view.kind !== "summary") {
      return;
    }
    expect(view.providerReady).toBe(false);
    expect(view.locations.every((location) => location.paymentsReady === false)).toBe(true);
  });

  it("does not treat empty available methods as Payments ready on the store or any branch", () => {
    const payload = quotesNoAvailableMethods();
    expect(payload.publicSummary.paymentMethods.available).toEqual([]);
    expect(
      payload.publicSummary.locations.some(
        (location) => location.processingOwner === "payments_service" && location.checkoutAvailable,
      ),
    ).toBe(true);
    expect(isProviderReady(payload)).toBe(false);
    const view = resolvePaymentReadinessView({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload,
    });
    expect(view.kind).toBe("summary");
    if (view.kind !== "summary") {
      return;
    }
    expect(view.providerReady).toBe(false);
    expect(view.methods).toEqual([]);
    expect(view.locations.every((location) => location.paymentsReady === false)).toBe(true);
  });

  it("shows the unregistered fixture as not ready with blocked checkouts", () => {
    const view = resolvePaymentReadinessView(authorized("unregistered"));
    expect(view.kind).toBe("summary");
    if (view.kind !== "summary") {
      return;
    }
    expect(view.registration).toBe("unregistered");
    expect(view.providerReady).toBe(false);
    expect(view.newCheckoutsBlocked).toBe(true);
    expect(view.locations.every((location) => location.checkoutAvailable === false)).toBe(true);
  });

  it("keeps loading, unknown, unavailable and unauthorized as distinct views and discards stale payloads", () => {
    const stale = fixturePayload("quotes");
    const azur = fixtureSelection("azur");

    expect(resolvePaymentReadinessView({ selection: azur, requestStatus: "loading", payload: stale }).kind).toBe(
      "loading",
    );
    expect(resolvePaymentReadinessView({ selection: azur, requestStatus: "unknown", payload: stale }).kind).toBe(
      "unknown",
    );
    expect(resolvePaymentReadinessView({ selection: azur, requestStatus: "unavailable", payload: stale }).kind).toBe(
      "unavailable",
    );
    expect(resolvePaymentReadinessView({ selection: azur, requestStatus: "unauthorized", payload: stale }).kind).toBe(
      "unauthorized",
    );
  });

  it("rejects mismatched storefront or tenant scope instead of showing the previous store", () => {
    const quotesPayload = fixturePayload("quotes");
    const azurSelection = fixtureSelection("azur");
    const storefrontMismatch = resolvePaymentReadinessView({
      selection: azurSelection,
      requestStatus: "authorized",
      payload: quotesPayload,
    });
    expect(storefrontMismatch.kind).toBe("mismatch");

    const tenantMismatch = resolvePaymentReadinessView({
      selection: {
        tenantPublicId: fixtureSelection("azur").tenantPublicId,
        storefrontPublicId: fixtureSelection("quotes").storefrontPublicId,
      },
      requestStatus: "authorized",
      payload: quotesPayload,
    });
    expect(tenantMismatch.kind).toBe("mismatch");
  });

  it("does not treat a published manifest as provider-ready", () => {
    const payload = publishedManifestNotReadyPayload();
    expect(payload.document.state).toBe("published");
    expect(payload.document.configVersion).toBe(1);
    expect(isProviderReady(payload)).toBe(false);

    const view = resolvePaymentReadinessView({
      selection: fixtureSelection("quotes"),
      requestStatus: "authorized",
      payload,
    });
    expect(view.kind).toBe("summary");
    if (view.kind !== "summary") {
      return;
    }
    expect(view.providerReady).toBe(false);
    expect(view.tenantSettingsState).toBe("published");
    expect(view.missingConfiguration).toEqual(["Published payment route unavailable"]);
  });
});

describe("toApprovedPublicSummary", () => {
  it.each(["quotes", "azur", "unregistered"] as const)(
    "keeps only approved public fields for %s and passes the leak guard",
    (store) => {
      const approved = toApprovedPublicSummary(fixturePayload(store));
      const leaks = findPublicPaymentSettingsLeaks({
        storefrontPublicId: approved.storefrontPublicId,
        registration: approved.registration,
        environment: approved.environment,
        isTest: approved.isTest,
        currency: approved.currency,
        locations: approved.locations.map(({ locationPublicId, processingOwner, checkoutAvailable }) => ({
          locationPublicId,
          processingOwner,
          checkoutAvailable,
        })),
        paymentMethods: approved.paymentMethods,
        configVersion: approved.configVersion,
      });
      expect(leaks).toEqual([]);
      expect(JSON.stringify(approved)).not.toMatch(/merchant|providerAccount|bindingKey|pilotEnabled|missingConfiguration/i);
    },
  );
});
