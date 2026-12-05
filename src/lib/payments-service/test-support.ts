import { randomUUID } from "node:crypto";

import type { PaymentsServiceApiConfig } from "@/lib/payments-service/config";
import type { PaymentsRefundStatus, PaymentsStatus } from "@/lib/payments-service/client";

export const TEST_PAYMENTS_API_CONFIG: PaymentsServiceApiConfig = {
  mode: "sandbox",
  baseUrl: "https://payments-api.sandbox.test",
  tokenScope: "api://payments-api-sandbox-test/.default",
  applicationId: "2892f474-3a95-4a48-b47d-6c5de846fd0a",
  allowedRedirectHosts: ["checkout.stripe.com"],
  requestTimeoutMs: 8000,
};

export function makeTestAccessToken(roles: string[]) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({ roles })}.test-signature`;
}

export type FakeIntent = {
  id: string;
  idempotencyKey: string;
  merchantId: string;
  amountMinor: string;
  currency: string;
  clientReference: string;
  status: PaymentsStatus;
  redirectUrl: string | null;
};

export type FakeRefund = {
  id: string;
  paymentId: string;
  idempotencyKey: string;
  amountMinor: string;
  currency: string;
  clientReference: string;
  status: PaymentsRefundStatus;
};

export type RecordedPaymentsRequest = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
};

type CreateBehaviour =
  | "accept"
  | "payments_not_enabled"
  | "forbidden"
  | "timeout_after_accept"
  | "server_error"
  | "usd_response"
  | "foreign_redirect";

/**
 * In-memory stand-in for the Payments sandbox API that speaks the contract on
 * payments-platform cursor/payments-sandbox-api (e5361b7e8f0de360a9e8d4940a1df925773c6f4b)
 * over `fetch`. Only the create response that opens the checkout carries
 * `next_action`; a replay with the same idempotency key returns the same
 * payment with `next_action: null`, and reads never carry it.
 */
export function createFakePaymentsService(
  options: { onCreate?: (intent: FakeIntent) => Promise<void> | void } = {},
) {
  const intents = new Map<string, FakeIntent>();
  const refunds = new Map<string, FakeRefund>();
  const requests: RecordedPaymentsRequest[] = [];
  const createBehaviours: CreateBehaviour[] = [];
  let readBehaviour: "ok" | "server_error" | "timeout" = "ok";
  let refundReadBehaviour: "ok" | "server_error" = "ok";
  let newCheckouts: "enabled" | "disabled" = "enabled";
  const readOverrides = new Map<string, Partial<Pick<FakeIntent, "amountMinor" | "currency">>>();

  function intentBody(
    intent: FakeIntent,
    options: { withNextAction?: boolean; currencyOverride?: string } = {},
  ) {
    return {
      id: intent.id,
      merchant_id: intent.merchantId,
      amount_minor: intent.amountMinor,
      currency: options.currencyOverride ?? intent.currency,
      provider: "stripe",
      client_reference: intent.clientReference,
      status: intent.status,
      next_action:
        options.withNextAction && intent.redirectUrl
        ? {
            type: "redirect",
            url: intent.redirectUrl,
            expires_at: "2026-12-05T20:00:00Z",
          }
        : null,
      created_at: "2026-12-05T18:00:00Z",
      updated_at: "2026-12-05T18:00:00Z",
    };
  }

  function refundBody(refund: FakeRefund) {
    return {
      id: refund.id,
      payment_id: refund.paymentId,
      amount_minor: refund.amountMinor,
      currency: refund.currency,
      status: refund.status,
      created_at: "2026-12-05T18:30:00Z",
    };
  }

  function json(status: number, body: unknown) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    const method = init?.method ?? "GET";
    requests.push({ method, path: url.pathname, headers, body });

    if (method === "POST" && url.pathname === "/v1/payment-intents") {
      if (newCheckouts === "disabled") {
        return json(503, { error: "new_checkouts_disabled" });
      }
      const behaviour = createBehaviours.shift() ?? "accept";
      if (behaviour === "payments_not_enabled") {
        return json(503, { code: "PAYMENTS_NOT_ENABLED", message: "Payment processing is not enabled." });
      }
      if (behaviour === "forbidden") {
        return json(403, { code: "FORBIDDEN" });
      }
      if (behaviour === "server_error") {
        return json(500, { code: "INTERNAL" });
      }

      const key = headers["idempotency-key"];
      const payload = body as Record<string, string>;
      let intent = intents.get(key);
      const opened = !intent;
      if (!intent) {
        intent = {
          id: randomUUID(),
          idempotencyKey: key,
          merchantId: payload.merchant_id,
          amountMinor: payload.amount_minor,
          currency: payload.currency,
          clientReference: payload.client_reference,
          status: "pending",
          redirectUrl:
            behaviour === "foreign_redirect"
              ? "https://pay.example.test/session"
              : `https://checkout.stripe.com/c/pay/cs_test_${randomUUID().replaceAll("-", "")}`,
        };
        intents.set(key, intent);
        await options.onCreate?.(intent);
      }

      if (behaviour === "timeout_after_accept") {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }

      return json(
        201,
        intentBody(intent, {
          withNextAction: opened,
          currencyOverride: behaviour === "usd_response" ? "USD" : undefined,
        }),
      );
    }

    const lookup = /^\/v1\/payment-intents\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && lookup) {
      if (readBehaviour === "timeout") {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      if (readBehaviour === "server_error") {
        return json(503, { code: "UNAVAILABLE" });
      }
      const intent = [...intents.values()].find((candidate) => candidate.id === lookup[1]);
      return intent
        ? json(200, intentBody({ ...intent, ...readOverrides.get(intent.id) }))
        : json(404, { code: "NOT_FOUND" });
    }

    const refund = /^\/v1\/payment-intents\/([^/]+)\/refunds$/.exec(url.pathname);
    if (method === "POST" && refund) {
      const key = headers["idempotency-key"];
      const payload = body as Record<string, string>;
      const intent = [...intents.values()].find((candidate) => candidate.id === refund[1]);
      if (!intent) {
        return json(404, { code: "NOT_FOUND" });
      }
      let stored = refunds.get(key);
      if (!stored) {
        stored = {
          id: randomUUID(),
          paymentId: intent.id,
          idempotencyKey: key,
          amountMinor: payload.amount_minor,
          currency: intent.currency,
          clientReference: payload.client_reference,
          status: "pending",
        };
        refunds.set(key, stored);
      }
      return json(202, refundBody(stored));
    }

    const refundLookup = /^\/v1\/refunds\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && refundLookup) {
      if (readBehaviour === "server_error" || refundReadBehaviour === "server_error") {
        return json(503, { error: "sandbox_unavailable" });
      }
      const stored = [...refunds.values()].find((candidate) => candidate.id === refundLookup[1]);
      return stored ? json(200, refundBody(stored)) : json(404, { error: "not_found" });
    }

    return json(404, { code: "NOT_FOUND" });
  }) as typeof fetch;

  return {
    fetch: fetchImpl,
    intents,
    refunds,
    requests,
    queueCreate(...behaviours: CreateBehaviour[]) {
      createBehaviours.push(...behaviours);
    },
    /** `timeout` fails payment reads the way `AbortSignal.timeout` fails a fetch. */
    setReadBehaviour(behaviour: "ok" | "server_error" | "timeout") {
      readBehaviour = behaviour;
    },
    /** PAYMENTS_SANDBOX_NEW_CHECKOUTS: disabled refuses every create, replays included, before storing anything. */
    setNewCheckouts(value: "enabled" | "disabled") {
      newCheckouts = value;
    },
    setRefundReadBehaviour(behaviour: "ok" | "server_error") {
      refundReadBehaviour = behaviour;
    },
    /** Changes what reads report without changing the create response. */
    setReadFields(paymentId: string, fields: Partial<Pick<FakeIntent, "amountMinor" | "currency">>) {
      readOverrides.set(paymentId, fields);
    },
    setIntentFields(paymentId: string, fields: Partial<Pick<FakeIntent, "amountMinor" | "currency">>) {
      const intent = [...intents.values()].find((candidate) => candidate.id === paymentId);
      if (!intent) {
        throw new Error(`Unknown fake payment ${paymentId}`);
      }
      Object.assign(intent, fields);
    },
    /** Sets what Payments reports for a refund, including a later succeeded-to-failed correction. */
    setRefundStatus(refundId: string, status: PaymentsRefundStatus) {
      const refund = [...refunds.values()].find((candidate) => candidate.id === refundId);
      if (!refund) {
        throw new Error(`Unknown fake refund ${refundId}`);
      }
      refund.status = status;
    },
    setStatus(paymentId: string, status: PaymentsStatus) {
      const intent = [...intents.values()].find((candidate) => candidate.id === paymentId);
      if (!intent) {
        throw new Error(`Unknown fake payment ${paymentId}`);
      }
      intent.status = status;
    },
  };
}
