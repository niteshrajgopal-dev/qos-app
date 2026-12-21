import { afterEach, describe, expect, it, vi } from "vitest";
import { fixturePayload, fixtureSelection } from "../payment-readiness/fixtures";
import { applyRoute, checkServiceAccess, publishDesign, reviewableDesign } from "./setup-client";

afterEach(() => { vi.unstubAllGlobals(); });

function fixture(key: "azur" | "quotes") {
  const { document: current, publicSummary: publicPreview } = structuredClone(fixturePayload(key));
  const selection = { tenantId: "tenant-1", ...fixtureSelection(key) };
  const draft = { configVersion: 1, draftRevision: 2, tenant: current.tenant };
  const data = { kind: "setup", current, publicPreview, draft, storefrontPublicId: selection.storefrontPublicId };
  const published = {
    ...data, draft: null, current: { ...current, state: "published", configVersion: 1 },
    publicPreview: { ...publicPreview, configVersion: 1 },
  };
  const location = publicPreview.locations[0].locationPublicId;
  const send = () => publishDesign(selection, data, location, new AbortController().signal);
  return { send, published, data, location };
}

describe("saved payment design publication", () => {
  it.each(["quotes", "azur"] as const)("pins the reviewed %s draft without sending edited settings", async key => {
    const { send, published, location, data } = fixture(key);
    const request = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
      .mockResolvedValue(Response.json({ paymentSettings: published }));
    vi.stubGlobal("fetch", request);
    await send();
    expect(request).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0];
    expect(url).toBe("/api/tenants/tenant-1/storefronts/" + data.storefrontPublicId + "/payment-settings/publish");
    expect(options.method).toBe("POST");
    expect(JSON.parse(String(options.body))).toEqual({
      basis: { locationPublicId: location, configVersion: 0, routeVersion: data.current.operator.routeVersion ?? null },
      expectedConfigVersion: 1, expectedDraftRevision: 2,
    });
  });

  it("requires a reload after a mixed, stale or lost acknowledgement without retrying", async () => {
    const { send, published } = fixture("quotes");
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ paymentSettings: fixture("azur").published }))
      .mockResolvedValueOnce(Response.json({ paymentSettings: { ...published, publicPreview: { ...published.publicPreview, configVersion: 0 } } }))
      .mockRejectedValueOnce(new Error("Connection lost"));
    vi.stubGlobal("fetch", request);
    for (let i = 0; i < 3; i++) await expect(send()).rejects.toMatchObject({ status: 409 });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("rejects an access result for a different store or route", async () => {
    const { data } = fixture("azur");
    const selection = { tenantId: "tenant-1", ...fixtureSelection("azur") };
    const request = vi.fn().mockResolvedValueOnce(Response.json({
      ...fixtureSelection("quotes"), access: "supported", merchantCard: "enabled", routeVersion: null,
    })).mockResolvedValueOnce(Response.json({ ...selection, access: "supported", merchantCard: "enabled", routeVersion: 99 }));
    vi.stubGlobal("fetch", request);
    for (let i = 0; i < 2; i++) {
      await expect(checkServiceAccess(selection, data, new AbortController().signal)).rejects.toMatchObject({ status: 409 });
    }
  });

  it("does not infer merchant access from manifest support", async () => {
    const { data } = fixture("azur");
    const selection = { tenantId: "tenant-1", ...fixtureSelection("azur") };
    const response = { ...selection, routeVersion: data.current.operator.routeVersion ?? null, access: "supported" };
    const request = vi.fn().mockResolvedValueOnce(Response.json(response))
      .mockResolvedValueOnce(Response.json({ ...response, access: "denied", merchantCard: "enabled" }))
      .mockResolvedValueOnce(Response.json({ ...response, merchantCard: "disabled" }));
    vi.stubGlobal("fetch", request);
    const check = () => checkServiceAccess(selection, data, new AbortController().signal);
    await expect(check()).rejects.toMatchObject({ status: 409 });
    await expect(check()).rejects.toMatchObject({ status: 409 });
    await expect(check()).resolves.toEqual({ access: "supported", merchantCard: "disabled" });
  });

  it("requires an explicit request and consistent service and merchant results for Stripe", async () => {
    const { data } = fixture("azur");
    const selection = { tenantId: "tenant-1", ...fixtureSelection("azur") };
    const response = { ...selection, routeVersion: data.current.operator.routeVersion ?? null, access: "supported",
      merchantCard: "enabled", stripeRead: "verified" };
    const request = vi.fn().mockResolvedValueOnce(Response.json(response))
      .mockResolvedValueOnce(Response.json({ ...response, merchantCard: "disabled" }))
      .mockResolvedValueOnce(Response.json(response));
    vi.stubGlobal("fetch", request);
    const check = (probe: boolean) => checkServiceAccess(selection, data, new AbortController().signal, probe);
    await expect(check(false)).rejects.toMatchObject({ status: 409 });
    await expect(check(true)).rejects.toMatchObject({ status: 409 });
    await expect(check(true)).resolves.toMatchObject({ stripeRead: "verified" });
    expect(new Headers(request.mock.calls[0][1].headers).has("X-QOS-Stripe-Read")).toBe(false);
    expect(new Headers(request.mock.calls[2][1].headers).get("X-QOS-Stripe-Read")).toBe(String(response.routeVersion));
  });

  it("blocks settings the editor cannot display", async () => {
    const { data, send } = fixture("azur");
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    data.draft.tenant.checkoutCopy.overrides["status.succeeded.title"] = { ar: "fixture" };
    expect(reviewableDesign(data.draft.tenant)).toBe(false);
    await expect(send()).rejects.toMatchObject({ status: 409 });
    expect(request).not.toHaveBeenCalled();
  });
});

describe("route confirmation", () => {
  it.each(["quotes", "azur"] as const)("sends only the reviewed %s switch and refuses ambiguous writes", async key => {
    const selection = { tenantId: "tenant-1", ...fixtureSelection(key) };
    const basis = { locationPublicId: fixture(key).location, routeVersion: 3, configVersion: 0 };
    const input = { action: "rollback" as const, basis, expectedDraftRevision: 0,
      approvalId: "00000000-0000-4000-8000-000000000012" };
    const receipt = { ...selection, routeVersion: 4, processingOwner: "legacy_qos" };
    const request = vi.fn().mockResolvedValueOnce(Response.json(receipt))
      .mockResolvedValueOnce(Response.json({ ...receipt, routeVersion: 5 }))
      .mockResolvedValueOnce(Response.json({ ...receipt, storefrontPublicId: "other" }))
      .mockResolvedValueOnce(Response.json({ ...receipt, processingOwner: "payments_service" }))
      .mockRejectedValueOnce(new Error("lost"));
    vi.stubGlobal("fetch", request);
    const run = () => applyRoute(selection, input, new AbortController().signal);
    await expect(run()).resolves.toBe(4);
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual(input);
    for (let i = 0; i < 4; i++) await expect(run()).rejects.toMatchObject({ status: 409 });
    expect(request).toHaveBeenCalledTimes(5);
  });
});
