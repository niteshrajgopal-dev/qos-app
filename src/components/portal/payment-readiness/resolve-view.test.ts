import { describe, expect, it } from "vitest";

import { findPublicPaymentSettingsLeaks } from "@/lib/payments-settings/contract";

import {
  fixturePayload,
  fixtureSelection,
  publishedManifestNotReadyPayload,
  readStorefrontPaymentFixture,
} from "./fixtures";
import { isProviderReady, resolvePaymentReadinessView, toApprovedPublicSummary } from "./resolve-view";
import type { PaymentReadinessPanelProps } from "./types";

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
      fixture.public.withPaymentsService.locations.map((location) => ({
        locationPublicId: location.locationPublicId,
        checkoutAvailable: location.checkoutAvailable,
      })),
    );
    expect(view.providerReady).toBe(true);
    expect(view.tenantSettingsState).toBe("default");
    expect(view.configVersion).toBe(0);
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
        locations: approved.locations,
        paymentMethods: approved.paymentMethods,
        configVersion: approved.configVersion,
      });
      expect(leaks).toEqual([]);
      expect(JSON.stringify(approved)).not.toMatch(/merchant|providerAccount|bindingKey|pilotEnabled|missingConfiguration/i);
    },
  );
});
