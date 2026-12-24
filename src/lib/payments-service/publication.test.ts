import { describe, expect, it, vi } from "vitest";
import { checkPublication, createPaymentsServiceClient } from "./client";
import { expectedPublication, publicationEvidence } from "./publication";
import { makeTestAccessToken, TEST_PAYMENTS_API_CONFIG as config } from "./test-support";

const getToken = async () => makeTestAccessToken(["Payments.Read", "Payments.Create"]);

describe.each(["quotes", "azur"])("%s publication comparison", store => {
  const merchant = { applicationId: config.applicationId, merchantId: "00000000-0000-4000-8000-000000000001" };
  const route = { providerAccountId: "00000000-0000-4000-8000-000000000002", bindingVersion: 3 };
  const urls = { returnUrl: "https://" + store + ".test/checkout/success", cancelUrl: "https://" + store + ".test/checkout/cancelled" };
  const publication = publicationEvidence.parse({
    bindingId: "00000000-0000-4000-8000-000000000003", destinationId: "00000000-0000-4000-8000-000000000004",
    inboxUrl: "https://api.test/api/webhooks/payments", methods: ["card"], currencies: ["AED"],
    capabilities: ["hosted_redirect", "partial_refund"], operations: ["initiate", "authenticate_callback", "retrieve", "reconcile", "refund"],
  });
  const pin = expectedPublication(merchant, route, { ...urls, publication })!;

  it("fails closed for incomplete evidence, mismatches, malformed responses and timeouts", async () => {
    expect(expectedPublication(merchant, route, urls)).toBeNull();
    expect(publicationEvidence.safeParse({ ...publication, operations: ["initiate"] }).success).toBe(false);
    for (const body of [{ matches: false }, { matches: true, extra: true }, { matches: "true" }]) {
      expect(await checkPublication(config, store, pin, { getToken, fetch: async () => Response.json(body) })).toBe(false);
    }
    expect(await checkPublication(config, store, pin, { getToken, fetch: async () => { throw new Error("timeout"); } })).toBe(false);
  });

  it("repeats the exact expectation on reservation", async () => {
    const send = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).expected_publication).toEqual(pin);
      return Response.json({ matches: true });
    });
    const deps = { getToken, fetch: send };
    expect(await checkPublication(config, store, pin, deps)).toBe(true);
    await createPaymentsServiceClient(config, deps).createPaymentIntent({
      merchantReference: store, amountMinor: "100", currency: "AED", clientReference: "test",
      idempotencyKey: "qos.test.payment.create", expectedPublication: pin,
    });
    expect(send).toHaveBeenCalledTimes(2);
    for (const [, init] of send.mock.calls) expect(JSON.parse(String(init?.body)).expected_publication).toEqual(pin);
  });
});
