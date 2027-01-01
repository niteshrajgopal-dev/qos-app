import { describe, expect, it } from "vitest";

import { CheckoutPaymentContractError } from "@/lib/checkout/checkout-payment-contract";
import type { CheckoutPaymentOutcomeStatus } from "@/lib/checkout/checkout-payment-outcome-contract";
import {
  assertNoServerOwnedCheckoutFields,
  parseSupportedCheckoutContractVersion,
  toStorefrontCheckoutAttemptFromCreate,
  toStorefrontCheckoutAttemptFromOutcome,
} from "@/lib/checkout/storefront-checkout-contract";
import { buildStoreFixture, FIXTURE_STORES } from "@/lib/payments-settings/fixture-builder";

const context = { storefrontPublicId: "stf_azur_08f83237", locationPublicId: "loc_al-warqaa_a8e66638" };
const quotesV1 = (() => {
  const { v1 } = buildStoreFixture(FIXTURE_STORES[0]).checkout;
  if (!v1) {
    throw new Error("Quotes must keep checking out.");
  }
  return v1;
})();

const makeError = (message: string, status: number) =>
  new CheckoutPaymentContractError(message, status, "contractVersion");

describe("storefront checkout contract version 2 (QOS-243)", () => {
  it("accepts versions 1 and 2 and keeps the existing errors for anything else", () => {
    expect(parseSupportedCheckoutContractVersion("1", "checkout payment", makeError)).toBe(1);
    expect(parseSupportedCheckoutContractVersion("2", "checkout payment", makeError)).toBe(2);
    expect(() => parseSupportedCheckoutContractVersion("3", "checkout payment", makeError)).toThrow(
      "Unsupported checkout payment contract version 3.",
    );
    expect(() => parseSupportedCheckoutContractVersion(null, "checkout payment", makeError)).toThrow(
      "contractVersion query parameter is required.",
    );
  });

  it.each(["fixture", "sandbox"] as const)("preserves the %s mode and reviewed version on v2 create", providerMode => {
    const source = quotesV1.create.paymentAttempt;
    const isLabelledFixture = providerMode === "fixture";
    const result = toStorefrontCheckoutAttemptFromCreate({
      ...source, quoteVersion: 7, providerMode,
      handoff: {
        ...source.handoff, isLabelledFixture, kind: isLabelledFixture ? "fixture" : "hosted_checkout_url",
        url: isLabelledFixture ? "https://example.test/checkout/success?fixture=1" : source.handoff.url,
      },
    }, context);
    expect(result).toMatchObject({
      contractVersion: 2, providerMode, quoteVersion: 7, isTest: true, isTerminal: false,
      nextAction: { type: "redirect", isLabelledFixture },
    });
  });

  it("redirects only from the create response that opened the hosted page", () => {
    const create = quotesV1.create.paymentAttempt;
    expect(toStorefrontCheckoutAttemptFromCreate(create, context).nextAction).toEqual({
      type: "redirect",
      url: create.handoff.url,
      isLabelledFixture: false,
    });

    for (const status of ["pending", "unknown"] as const) {
      expect(toStorefrontCheckoutAttemptFromCreate({ ...create, status }, context).nextAction).toEqual({
        type: "poll",
        afterMs: 2000,
      });
    }
  });

  it.each<[CheckoutPaymentOutcomeStatus, string]>([
    ["pending", "poll"],
    ["provider_handoff", "poll"],
    ["unknown", "poll"],
    ["succeeded", "show_result"],
    ["failed", "show_result"],
    ["cancelled", "show_result"],
    ["expired", "show_result"],
  ])("tells the storefront to %s -> %s on a status read", (status, type) => {
    const outcome = {
      ...quotesV1.status.outcome,
      status,
      providerReference: "cs_test_internal",
      diagnostics: { lastProviderEventId: "evt_internal" },
    };
    const projected = toStorefrontCheckoutAttemptFromOutcome(outcome, context);
    expect(projected.nextAction.type).toBe(type);
    expect(projected.isTerminal).toBe(type === "show_result");
    expect(JSON.stringify(projected)).not.toMatch(/cs_test_internal|evt_internal|diagnostics|providerReference/);
  });

  it("links the status and return reads to the same storefront and branch", () => {
    const outcome = {
      ...quotesV1.status.outcome,
      paymentAttemptPublicId: "pa_with/odd chars",
    };
    const { links } = toStorefrontCheckoutAttemptFromOutcome(outcome, context);
    expect(links.status).toBe(
      "/api/public/checkout/payment-attempts/pa_with%2Fodd%20chars?contractVersion=2&storefrontPublicId=stf_azur_08f83237&locationPublicId=loc_al-warqaa_a8e66638",
    );
    expect(links.return).toBe(
      "/api/public/checkout/payment-returns/latest?contractVersion=2&storefrontPublicId=stf_azur_08f83237&locationPublicId=loc_al-warqaa_a8e66638",
    );
  });

  it.each(["tenantPublicId", "tenantId", "merchantId", "merchantReference", "applicationId", "processingOwner", "configVersion", "environment", "returnUrl", "cancelUrl"])(
    "refuses a client-supplied %s on a version 2 create",
    (field) => {
      expect(() => assertNoServerOwnedCheckoutFields({ [field]: "x" })).toThrow(
        expect.objectContaining({ statusCode: 400, field }),
      );
    },
  );
});
