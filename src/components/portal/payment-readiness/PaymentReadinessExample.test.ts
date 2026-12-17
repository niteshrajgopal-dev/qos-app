import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { QOS_STATES } from "@/components/qos-states";
import { STAFF_UI_COPY } from "@/lib/staff/locale";

import { paymentReadinessCopy } from "./copy";
import { fixtureSelection, readStorefrontPaymentFixture } from "./fixtures";
import { PaymentReadinessExample, PAYMENT_READINESS_DEMO_IDS, paymentReadinessDemoProps } from "./PaymentReadinessExample";
import type { PaymentReadinessDemoId } from "./types";

function renderExample(demo: PaymentReadinessDemoId, locale: "en" | "ar" = "en") {
  return renderToStaticMarkup(createElement(PaymentReadinessExample, { demo, locale }));
}

describe("PaymentReadinessExample", () => {
  it("covers each fixture store, disabled/unregistered, mismatch and distinct request states", () => {
    expect(PAYMENT_READINESS_DEMO_IDS).toEqual([
      "quotes",
      "azur",
      "unregistered",
      "mismatch",
      "loading",
      "unknown",
      "unavailable",
      "unauthorized",
      "manifest-not-ready",
      "rollback",
      "incomplete-azur",
    ]);

    const quotes = renderExample("quotes");
    expect(quotes).toContain(readStorefrontPaymentFixture("quotes").description);
    expect(quotes).toContain("stf_quotes_e748d7fc");
    expect(quotes).toContain('data-qos-configured="true"');
    expect(quotes).toContain("Configured in QOS");
    expect(quotes).toContain("Provider access not verified");
    expect(quotes).not.toContain("Payments ready");
    expect(quotes).not.toContain('data-provider-ready="true"');
    expect(quotes).not.toContain('data-icon="shield-check"');

    const azur = renderExample("azur");
    expect(azur).toContain("stf_azur_08f83237");
    expect(azur).toContain("loc_al-warqaa_a8e66638");
    expect(azur).toContain("loc_example_unauthorized");
    expect(azur).toContain('data-qos-configured="false"');
    expect(azur).toContain(paymentReadinessCopy("en").legacyCheckoutAvailable);
    expect(azur).toContain("Provider access not verified");
    expect(azur).not.toContain("stf_quotes_e748d7fc");
    expect(azur).not.toContain("Payments ready");

    const unregistered = renderExample("unregistered");
    expect(unregistered).toContain("stf_example_unregistered");
    expect(unregistered).toContain('data-qos-configured="false"');
    expect(unregistered).toContain("Provider access not verified");

    const mismatch = renderExample("mismatch");
    expect(mismatch).toContain('data-panel-state="mismatch"');
    expect(mismatch).not.toContain("stf_quotes_e748d7fc");
    expect(mismatch).not.toContain("loc_hbz-stadium_a02d8b1b");

    expect(renderExample("loading")).toContain('data-panel-state="loading"');
    expect(renderExample("unknown")).toContain('data-panel-state="unknown"');
    expect(renderExample("unavailable")).toContain('data-panel-state="unavailable"');
    expect(renderExample("unauthorized")).toContain('data-panel-state="unauthorized"');

    const published = renderExample("manifest-not-ready");
    expect(published).toContain('data-qos-configured="false"');
    expect(published).toContain(QOS_STATES.config_required.label);
    expect(published).toContain("Provider access not verified");
    expect(published).not.toContain(QOS_STATES.verified.label);
    expect(published).not.toContain("Payments ready");
    expect(published).not.toContain('data-icon="shield-check"');

    const rollback = renderExample("rollback");
    expect(rollback).toContain('data-qos-configured="false"');
    expect(rollback).toContain(paymentReadinessCopy("en").legacyCheckoutAvailable);
    expect(rollback).toContain("Provider access not verified");
    expect(rollback).not.toContain("Configured in QOS");
    expect(rollback).not.toContain("Payments ready");

    const incomplete = renderExample("incomplete-azur");
    expect(incomplete).toContain("Merchant reference is missing.");
    expect(incomplete).not.toContain("PAYMENTS_AZUR_MERCHANT_REFERENCE");
    expect(incomplete).toContain('data-qos-configured="false"');
    expect(incomplete).toContain("Provider access not verified");
  });

  it("discards the previous store when the demonstration selection changes", () => {
    const afterQuotes = renderExample("quotes");
    expect(afterQuotes).toContain(fixtureSelection("quotes").storefrontPublicId);

    const afterAzur = renderExample("azur");
    expect(afterAzur).not.toContain(fixtureSelection("quotes").storefrontPublicId);
    expect(afterAzur).not.toContain("loc_hbz-stadium_a02d8b1b");
    expect(afterAzur).toContain(fixtureSelection("azur").storefrontPublicId);

    const backToQuotes = renderExample("quotes");
    expect(backToQuotes).toContain(fixtureSelection("quotes").storefrontPublicId);
    expect(backToQuotes).not.toContain(fixtureSelection("azur").storefrontPublicId);
    expect(backToQuotes).not.toContain("loc_al-warqaa_a8e66638");
  });

  it("exposes keyboard-focusable demonstration tabs and no mutation controls", () => {
    const html = renderExample("quotes");
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-selected="true"');
    expect(html).not.toMatch(/tabindex="-1"/);
    expect(html).not.toMatch(/>\s*(Publish|Roll back|Rollback|Enable)\s*</);
    expect(paymentReadinessDemoProps("loading").requestStatus).toBe("loading");
  });

  it("holds a mobile-first layout and supports rtl without inventing Arabic", () => {
    const mobile = renderExample("quotes", "en");
    expect(mobile).toContain("max-width:100%");
    expect(mobile).toContain("min-width:0");
    expect(mobile).toContain("padding-inline:var(--space-4)");
    expect(mobile).toContain("flex-wrap:wrap");

    const arabic = renderExample("azur", "ar");
    expect(arabic).toContain('dir="rtl"');
    expect(arabic).toContain(STAFF_UI_COPY.ar.store);
    expect(arabic).toContain(paymentReadinessCopy("en").title);
  });
});
