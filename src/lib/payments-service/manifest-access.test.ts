import { describe, expect, it, vi } from "vitest";
import { checkStripeSandboxRead, checkSandboxManifest, checkMerchantCard } from "./client";

const config = {
  mode: "sandbox" as const, baseUrl: "https://payments.example.test", tokenScope: "api://payments/.default",
  applicationId: "fixture", allowedRedirectHosts: [], requestTimeoutMs: 1000,
};
const getToken = async () => "fixture." + Buffer.from(JSON.stringify({ roles: ["Payments.Read"] })).toString("base64url");
const manifest = {
  contract: "payments.provider-manifest", contract_version: "1", manifest_version: 1, provider: "stripe",
  status: "sandbox_enabled", modes: ["sandbox"], operations: { initiate: "supported" },
  capabilities: { hosted_redirect: "supported" }, methods: { confirmation: "confirmed", values: ["card"] },
  currencies: { confirmation: "confirmed", values: [{ code: "AED", exponent: 2 }] },
};

describe("read-only sandbox adapter access", () => {
  it("uses only the fixed authenticated manifest endpoint", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(manifest));
    await expect(checkSandboxManifest(config, { fetch, getToken })).resolves.toBe("supported");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toBe(config.baseUrl + "/v1/provider-manifests/stripe");
    expect(fetch.mock.calls[0][1]).toMatchObject({
      method: "GET", redirect: "manual", cache: "no-store", body: undefined,
      headers: { Authorization: "Bearer " + await getToken() },
    });
  });

  it("never sends a request without the read role", async () => {
    const fetch = vi.fn();
    expect(await checkSandboxManifest(config, { fetch, getToken: async () => "invalid" })).toBe("denied");
    expect(await checkSandboxManifest(config, { fetch, getToken: async () => { throw Error(); } })).toBe("unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [403, {}, "denied"], [503, {}, "unavailable"], [302, {}, "unavailable"],
    [200, { provider: "other" }, "unavailable"], [200, { contract_version: "2" }, "unavailable"],
    [200, { status: "disabled" }, "incompatible"], [200, { methods: { confirmation: "unconfirmed", values: ["card"] } }, "incompatible"],
    [200, { currencies: { confirmation: "confirmed", values: [{ code: "AED", exponent: 0 }] } }, "incompatible"],
  ] as const)("handles %i with %j", async (status, patch, expected) => {
    const fetch = async () => Response.json({ ...manifest, ...patch }, { status });
    expect(await checkSandboxManifest(config, { fetch, getToken })).toBe(expected);
  });
});

describe("merchant-scoped AED card discovery", () => {
  const card = { provider: "stripe", method_code: "card", availability: "enabled" };
  it("encodes the registered reference and asks Payments for AED only", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ methods: [card] }));
    expect(await checkMerchantCard(config, "cafe & currency=USD", { getToken, fetch })).toBe("enabled");
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe(config.baseUrl + "/v1/payment-methods?merchant_id=cafe+%26+currency%3DUSD&currency=AED");
    expect(init).toMatchObject({ method: "GET", redirect: "manual", cache: "no-store", body: undefined });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [200, { methods: [] }, "disabled"],
    [200, { methods: [{ ...card, availability: "disabled" }] }, "disabled"],
    [200, { methods: [{ ...card, provider: "paynow" }] }, "disabled"],
    [200, { methods: [card, card] }, "unavailable"],
    [200, { methods: [card, null] }, "unavailable"],
    [200, { methods: [card], extra: true }, "unavailable"],
    [200, null, "unavailable"],
    [403, {}, "denied"], [404, {}, "unavailable"], [503, {}, "unavailable"],
  ] as const)("classifies %i and %j without treating a manifest as a merchant grant", async (status, value, result) => {
    const fetch = async () => Response.json(value, { status });
    expect(await checkMerchantCard(config, "fixture", { getToken, fetch })).toBe(result);
  });

  it("skips missing references and tokens without Payments.Read", async () => {
    const fetch = vi.fn();
    expect(await checkMerchantCard(config, null, { getToken, fetch })).toBe("unavailable");
    expect(await checkMerchantCard(config, "fixture", { getToken: async () => "invalid", fetch })).toBe("denied");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("explicit Stripe sandbox read", () => {
  const binding = {
    merchantReference: "cafe", merchantId: "16d67491-bec3-488c-b582-6617d5160443",
    providerAccountId: "16d67491-bec3-488c-b582-6617d5160444",
  };
  it("uses only the authorized account and sends one fixed request", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ access: "verified" }));
    expect(await checkStripeSandboxRead(config, binding, { getToken, fetch })).toBe("verified");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toBe(config.baseUrl + "/v1/payment-methods/check-access");
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: "POST", redirect: "manual", cache: "no-store" });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
      merchant_id: "cafe", expected_merchant_id: binding.merchantId, expected_provider_account_id: binding.providerAccountId,
      provider: "stripe", currency: "AED",
    });
  });
  it("requires the read role and both IDs and rejects ambiguous responses", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ access: "verified", extra: true }));
    expect(await checkStripeSandboxRead(config, { ...binding, merchantId: null }, { getToken, fetch })).toBe("unavailable");
    expect(await checkStripeSandboxRead(config, binding, { getToken: async () => "invalid", fetch })).toBe("denied");
    expect(fetch).not.toHaveBeenCalled();
    expect(await checkStripeSandboxRead(config, binding, { getToken, fetch })).toBe("unavailable");
  });
});
