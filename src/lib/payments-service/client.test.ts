import { describe, expect, it, vi } from "vitest";

import {
  createPaymentsServiceClient,
  findPaymentsIntentMismatch,
} from "@/lib/payments-service/client";
import {
  createFakePaymentsService,
  makeTestAccessToken,
  TEST_PAYMENTS_API_CONFIG,
} from "@/lib/payments-service/test-support";

const ALL_ROLES = ["Payments.Create", "Payments.Read", "Payments.Refund"];

const CREATE_INPUT = {
  merchantReference: "quotes-sandbox",
  amountMinor: "3600",
  currency: "AED" as const,
  clientReference: "qos:ten_quotes_dev:pa_01",
  idempotencyKey: "qos.ten_quotes_dev.pa_01.create",
};

function clientFor(fake: ReturnType<typeof createFakePaymentsService>, roles = ALL_ROLES) {
  const getToken = vi.fn(async () => makeTestAccessToken(roles));
  return {
    getToken,
    client: createPaymentsServiceClient(TEST_PAYMENTS_API_CONFIG, { getToken, fetch: fake.fetch }),
  };
}

describe("Payments service client", () => {
  it("creates an AED intent with the exact minor amount as a decimal string", async () => {
    const fake = createFakePaymentsService();
    const { client, getToken } = clientFor(fake);

    const result = await client.createPaymentIntent(CREATE_INPUT);

    expect(result.kind).toBe("ok");
    expect(getToken).toHaveBeenCalledWith("api://payments-api-sandbox-test/.default");
    expect(fake.requests).toHaveLength(1);
    const [request] = fake.requests;
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/v1/payment-intents");
    expect(request.headers["idempotency-key"]).toBe("qos.ten_quotes_dev.pa_01.create");
    expect(request.headers.authorization).toMatch(/^Bearer /);
    expect(request.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(request.body).toEqual({
      merchant_id: "quotes-sandbox",
      amount_minor: "3600",
      currency: "AED",
      provider: "stripe",
      client_reference: "qos:ten_quotes_dev:pa_01",
    });
    if (result.kind === "ok") {
      expect(result.value.redirectUrl).toMatch(/^https:\/\/checkout\.stripe\.com\//);
      expect(result.value.amountMinor).toBe("3600");
    }
  });

  it("refuses to send non-AED or non-integer amounts", async () => {
    const fake = createFakePaymentsService();
    const { client } = clientFor(fake);

    await expect(
      client.createPaymentIntent({ ...CREATE_INPUT, currency: "USD" as "AED" }),
    ).resolves.toEqual({ kind: "rejected", reason: "invalid_request" });
    await expect(
      client.createPaymentIntent({ ...CREATE_INPUT, amountMinor: "36.00" }),
    ).resolves.toEqual({ kind: "rejected", reason: "invalid_request" });
    expect(fake.requests).toHaveLength(0);
  });

  it("does not call Payments with a token that lacks the needed role", async () => {
    const fake = createFakePaymentsService();
    const { client } = clientFor(fake, ["Payments.Read"]);

    await expect(client.createPaymentIntent(CREATE_INPUT)).resolves.toEqual({
      kind: "rejected",
      reason: "missing_role:Payments.Create",
    });
    expect(fake.requests).toHaveLength(0);
  });

  it("treats the disabled gate and authorization failures as definitely not created", async () => {
    const fake = createFakePaymentsService();
    const { client } = clientFor(fake);
    fake.queueCreate("payments_not_enabled", "forbidden");

    await expect(client.createPaymentIntent(CREATE_INPUT)).resolves.toMatchObject({
      kind: "rejected",
      reason: "payments_not_enabled",
      httpStatus: 503,
    });
    await expect(client.createPaymentIntent(CREATE_INPUT)).resolves.toMatchObject({
      kind: "rejected",
      reason: "forbidden",
    });
    expect(fake.intents.size).toBe(0);
  });

  it("treats 503 new_checkouts_disabled on create as not created, without affecting reads", async () => {
    const fake = createFakePaymentsService();
    const { client } = clientFor(fake);
    const created = await client.createPaymentIntent(CREATE_INPUT);
    if (created.kind !== "ok") throw new Error("expected ok");

    fake.setNewCheckouts("disabled");
    await expect(
      client.createPaymentIntent({
        ...CREATE_INPUT,
        clientReference: "qos:ten_quotes_dev:pa_02",
        idempotencyKey: "qos.ten_quotes_dev.pa_02.create",
      }),
    ).resolves.toEqual({ kind: "rejected", reason: "new_checkouts_disabled", httpStatus: 503 });
    await expect(client.getPaymentIntent(created.value.id)).resolves.toMatchObject({
      kind: "ok",
      value: { id: created.value.id },
    });
    expect(fake.intents.size).toBe(1);
  });

  it("treats timeouts, server errors and mismatched responses as unknown", async () => {
    const fake = createFakePaymentsService();
    const { client } = clientFor(fake);
    fake.queueCreate("timeout_after_accept", "server_error", "usd_response", "foreign_redirect");

    await expect(client.createPaymentIntent(CREATE_INPUT)).resolves.toMatchObject({
      kind: "unknown",
      reason: "transport",
    });
    await expect(client.createPaymentIntent(CREATE_INPUT)).resolves.toMatchObject({
      kind: "unknown",
      reason: "http_500",
    });
    await expect(client.createPaymentIntent(CREATE_INPUT)).resolves.toMatchObject({
      kind: "unknown",
      reason: "response_mismatch",
    });
    await expect(
      client.createPaymentIntent({ ...CREATE_INPUT, idempotencyKey: "qos.ten_quotes_dev.pa_02.create" }),
    ).resolves.toMatchObject({ kind: "unknown", reason: "response_mismatch" });
  });

  it("accepts a create replay that returns the same payment with next_action null", async () => {
    const fake = createFakePaymentsService();
    const { client } = clientFor(fake);

    const first = await client.createPaymentIntent(CREATE_INPUT);
    const second = await client.createPaymentIntent(CREATE_INPUT);

    if (first.kind !== "ok" || second.kind !== "ok") throw new Error("expected ok");
    expect(second.value.id).toBe(first.value.id);
    expect(first.value.redirectUrl).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(second.value.redirectUrl).toBeNull();
    expect(second.value.status).toBe("pending");
    expect(fake.intents.size).toBe(1);
  });

  it("reads a payment with the read role and reports amount and currency as Payments states them", async () => {
    const fake = createFakePaymentsService();
    const { client } = clientFor(fake);
    const created = await client.createPaymentIntent(CREATE_INPUT);
    if (created.kind !== "ok") throw new Error("expected ok");
    fake.setStatus(created.value.id, "succeeded");

    const read = await client.getPaymentIntent(created.value.id);
    expect(read).toMatchObject({
      kind: "ok",
      value: { status: "succeeded", amountMinor: "3600", currency: "AED", redirectUrl: null },
    });
    expect(fake.requests.at(-1)).toMatchObject({
      method: "GET",
      path: `/v1/payment-intents/${created.value.id}`,
    });
    expect(fake.requests.at(-1)?.headers.authorization).toMatch(/^Bearer /);

    fake.setIntentFields(created.value.id, { amountMinor: "3601", currency: "USD" });
    await expect(client.getPaymentIntent(created.value.id)).resolves.toMatchObject({
      kind: "ok",
      value: { amountMinor: "3601", currency: "USD" },
    });

    await expect(
      clientFor(fake, ["Payments.Create"]).client.getPaymentIntent(created.value.id),
    ).resolves.toEqual({ kind: "rejected", reason: "missing_role:Payments.Read" });

    fake.setReadBehaviour("server_error");
    await expect(client.getPaymentIntent(created.value.id)).resolves.toMatchObject({
      kind: "unknown",
    });
  });

  it("compares a Payments read with the obligation as exact strings", () => {
    const intent = {
      amountMinor: "3600",
      currency: "AED",
      merchantId: "quotes-sandbox",
      clientReference: "qos:ten_quotes_dev:pa_01",
    };
    expect(findPaymentsIntentMismatch(intent, CREATE_INPUT)).toBeNull();
    expect(findPaymentsIntentMismatch({ ...intent, amountMinor: "03600" }, CREATE_INPUT)).toBe(
      "amount_mismatch",
    );
    expect(findPaymentsIntentMismatch({ ...intent, amountMinor: "360" }, CREATE_INPUT)).toBe(
      "amount_mismatch",
    );
    expect(findPaymentsIntentMismatch({ ...intent, currency: "USD" }, CREATE_INPUT)).toBe(
      "currency_mismatch",
    );
    expect(findPaymentsIntentMismatch({ ...intent, merchantId: "azur-sandbox" }, CREATE_INPUT)).toBe(
      "merchant_mismatch",
    );
    expect(
      findPaymentsIntentMismatch({ ...intent, clientReference: "qos:ten_quotes_dev:pa_02" }, CREATE_INPUT),
    ).toBe("client_reference_mismatch");
  });

  it("requests refunds with the refund role and a stable idempotency key", async () => {
    const fake = createFakePaymentsService();
    const { client } = clientFor(fake);
    const created = await client.createPaymentIntent(CREATE_INPUT);
    if (created.kind !== "ok") throw new Error("expected ok");

    const refundInput = {
      paymentId: created.value.id,
      amountMinor: "1200",
      currency: "AED" as const,
      clientReference: "qos:ten_quotes_dev:prf_01",
      idempotencyKey: "qos.ten_quotes_dev.prf_01.refund",
    };
    const first = await client.createRefund(refundInput);
    const second = await client.createRefund(refundInput);

    expect(first).toMatchObject({ kind: "ok", value: { status: "pending", amountMinor: "1200" } });
    expect(second.kind === "ok" && first.kind === "ok" && second.value.id === first.value.id).toBe(
      true,
    );
    expect(fake.refunds.size).toBe(1);
    expect(fake.requests.at(-1)?.body).toEqual({
      amount_minor: "1200",
      client_reference: "qos:ten_quotes_dev:prf_01",
    });

    const readOnly = clientFor(fake, ["Payments.Create", "Payments.Read"]).client;
    await expect(readOnly.createRefund(refundInput)).resolves.toEqual({
      kind: "rejected",
      reason: "missing_role:Payments.Refund",
    });
  });

  it("reads a refund with the read role, including a later succeeded-to-failed correction", async () => {
    const fake = createFakePaymentsService();
    const { client } = clientFor(fake);
    const created = await client.createPaymentIntent(CREATE_INPUT);
    if (created.kind !== "ok") throw new Error("expected ok");
    const refund = await client.createRefund({
      paymentId: created.value.id,
      amountMinor: "3600",
      currency: "AED",
      clientReference: "qos:ten_quotes_dev:prf_02",
      idempotencyKey: "qos.ten_quotes_dev.prf_02.refund",
    });
    if (refund.kind !== "ok") throw new Error("expected ok");

    fake.setRefundStatus(refund.value.id, "succeeded");
    await expect(client.getRefund(refund.value.id)).resolves.toEqual({
      kind: "ok",
      value: {
        id: refund.value.id,
        paymentId: created.value.id,
        amountMinor: "3600",
        currency: "AED",
        status: "succeeded",
      },
    });
    const [read] = fake.requests.filter((request) => request.path === `/v1/refunds/${refund.value.id}`);
    expect(read.method).toBe("GET");
    expect(read.headers.authorization).toMatch(/^Bearer /);

    fake.setRefundStatus(refund.value.id, "failed");
    await expect(client.getRefund(refund.value.id)).resolves.toMatchObject({
      kind: "ok",
      value: { status: "failed" },
    });

    const noRead = clientFor(fake, ["Payments.Create", "Payments.Refund"]).client;
    await expect(noRead.getRefund(refund.value.id)).resolves.toEqual({
      kind: "rejected",
      reason: "missing_role:Payments.Read",
    });
    await expect(client.getRefund("not-a-uuid")).resolves.toEqual({
      kind: "rejected",
      reason: "invalid_request",
    });

    fake.setRefundReadBehaviour("server_error");
    await expect(client.getRefund(refund.value.id)).resolves.toMatchObject({ kind: "unknown" });
  });

  it("treats a malformed refund read as unknown", async () => {
    const refundId = "7d1f4c4e-1d0c-4f7a-9d55-2a8f3c1b9e01";
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          id: refundId,
          payment_id: "8c2f4c4e-1d0c-4f7a-9d55-2a8f3c1b9e02",
          amount_minor: "36.00",
          currency: "AED",
          status: "failed",
        }),
        { status: 200 },
      )) as typeof fetch;
    const client = createPaymentsServiceClient(TEST_PAYMENTS_API_CONFIG, {
      getToken: async () => makeTestAccessToken(ALL_ROLES),
      fetch: fetchImpl,
    });

    await expect(client.getRefund(refundId)).resolves.toEqual({
      kind: "unknown",
      reason: "response_mismatch",
      httpStatus: 200,
    });
  });
});
