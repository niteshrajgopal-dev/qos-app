import { describe, expect, it, vi } from "vitest";
import { checkSandboxManifest } from "./client";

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
