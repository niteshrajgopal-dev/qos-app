import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultCheckoutCopy } from "@/lib/payments-settings/contract";
import type { PaymentSetup } from "@/lib/payments-settings/setup";
import { fixturePayload, fixtureSelection } from "../payment-readiness/fixtures";
import { editCopy } from "./CheckoutDesign";
import { checkDesign, draftRequest, loadSetup, matchesSetup, saveDesign } from "./setup-client";

function setup(key: "azur" | "quotes" | "unregistered"): PaymentSetup {
  const { document: current, publicSummary } = structuredClone(fixturePayload(key));
  const entries = defaultCheckoutCopy();
  return {
    kind: "setup", current, draft: null,
    storefrontPublicId: current.scope.storefrontPublicId,
    history: { draft: null, design: null, route: null },
    publicPreview: publicSummary,
    connection: {
      applicationId: null, serviceName: null, serviceIdentity: null, inboxPath: "/api/webhooks/payments",
      inboxConfigured: false, applicationMatches: false, bindingVersion: null,
    },
    defaults: {
      branding: publicSummary.branding, button: entries["action.continueToPayment"], confirmation: entries["status.succeeded.title"],
    },
  };
}

const azur = { tenantId: "tenant-1", ...fixtureSelection("azur") };
const signal = new AbortController().signal;

afterEach(() => { vi.unstubAllGlobals(); });

describe("payment setup screen", () => {
  it.each(["quotes", "azur", "unregistered"] as const)("loads a coherent %s view", key => {
    expect(matchesSetup(fixtureSelection(key), setup(key))).toBe(true);
  });

  it("does not render a mismatched tenant, store or public subset", () => {
    expect(matchesSetup(azur, setup("quotes"))).toBe(false);
    expect(matchesSetup({ ...azur, tenantPublicId: "other" }, setup("azur"))).toBe(false);
    const data = setup("azur");
    data.publicPreview = setup("quotes").publicPreview;
    expect(matchesSetup(azur, data)).toBe(false);
  });

  it("refuses the false ready cases before rendering any branch badge", () => {
    const mutate = (change: (s: PaymentSetup) => void) => {
      const data = setup("azur");
      change(data);
      expect(matchesSetup(azur, data)).toBe(false);
    };
    mutate(s => { s.publicPreview.registration = "unregistered"; });
    mutate(s => { s.publicPreview.configVersion++; });
    mutate(s => { s.publicPreview.paymentMethods.available = []; });
    mutate(s => { s.current.operator.configurationComplete = false; });
    mutate(s => { s.current.operator.newCheckoutsBlocked = true; });
    mutate(s => { s.current.operator.processingOwner = "legacy_qos"; });
    mutate(s => { s.publicPreview.locations[0].processingOwner = "legacy_qos"; });
    mutate(s => { s.publicPreview.locations[1].processingOwner = "payments_service"; });
    mutate(s => { s.publicPreview.paymentMethods.available.push({ method: "apple_pay", isDefault: false }); });
  });

  it("keeps other copy and removes the old translation when English changes", () => {
    const tenant = setup("quotes").current.tenant;
    const key = "action.continueToPayment";
    tenant.checkoutCopy.overrides = {
      [key]: { en: "Old", ar: "approved" }, "action.retry": { en: "Try later" },
    };
    const next = editCopy(tenant, key, "Pay here");
    expect(next.checkoutCopy.overrides).toEqual({ [key]: { en: "Pay here" }, "action.retry": { en: "Try later" } });
    expect(editCopy(next, key, undefined).checkoutCopy.overrides).toEqual({ "action.retry": { en: "Try later" } });
    expect(tenant.checkoutCopy.overrides[key]?.en).toBe("Old");
  });

  it("drops mixed responses even after a successful HTTP read", async () => {
    vi.stubGlobal("fetch", async () => Response.json(setup("quotes")));
    await expect(loadSetup(azur, signal)).rejects.toMatchObject({ status: 502 });
  });

  it("sends only tenant design and concurrency checks, never operator data or destinations", async () => {
    const data = setup("azur");
    const input = draftRequest(data, "loc_al-warqaa_a8e66638", data.current.tenant);
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.method).toBe("PUT");
      expect(init.cache).toBe("no-store");
      expect(init.body).not.toMatch(/merchant|operator|applicationId|returnUrl|cancelUrl|bindingKey/i);
      return Response.json({ paymentSettings: setup("quotes") });
    });
    vi.stubGlobal("fetch", send);
    await expect(saveDesign(azur, input, signal)).rejects.toMatchObject({ status: 409 });
    expect(send.mock.calls[0][0]).toBe("/api/tenants/tenant-1/storefronts/" + azur.storefrontPublicId + "/payment-settings/draft");
  });

  it("does not show a stale preview, retry a write or call a provider", async () => {
    const data = setup("azur");
    const input = draftRequest(data, "loc_al-warqaa_a8e66638", data.current.tenant);
    const send = vi.fn(async () => Response.json({ kind: "preview", ...azur, locationPublicId: "loc_other",
      manifest: data.publicPreview }));
    vi.stubGlobal("fetch", send);
    await expect(checkDesign(azur, {
      ...input, action: "rollback", returnUrl: "", cancelUrl: "",
    }, signal)).rejects.toMatchObject({ status: 409 });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
