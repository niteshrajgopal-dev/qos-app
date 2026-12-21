import type { ExpectedPublication } from "./publication";
import { z } from "zod";
import { randomUUID } from "node:crypto";

import { DefaultAzureCredential, type TokenCredential } from "@azure/identity";

import type { PaymentsServiceApiConfig } from "@/lib/payments-service/config";

export const PAYMENTS_STATUSES = [
  "created",
  "pending",
  "requires_action",
  "processing",
  "unknown",
  "succeeded",
  "failed",
  "canceled",
  "partially_refunded",
  "refunded",
] as const;

export type PaymentsStatus = (typeof PAYMENTS_STATUSES)[number];

export const PAYMENTS_REFUND_STATUSES = [
  "pending",
  "processing",
  "unknown",
  "succeeded",
  "failed",
] as const;

export type PaymentsRefundStatus = (typeof PAYMENTS_REFUND_STATUSES)[number];

export type PaymentsRole = "Payments.Create" | "Payments.Read" | "Payments.Refund";

export type PaymentsIntent = {
  id: string;
  merchantId: string;
  amountMinor: string;
  currency: string;
  clientReference: string;
  status: PaymentsStatus;
  redirectUrl: string | null;
};

export type PaymentsRefund = {
  id: string;
  paymentId: string;
  amountMinor: string;
  currency: string;
  status: PaymentsRefundStatus;
};

/**
 * `rejected` means Payments definitively did not act (nothing reserved or
 * refunded), so QOS may release the obligation. `unknown` means it may have
 * acted; QOS must keep the obligation blocked until reconciled.
 */
export type PaymentsCallResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "rejected"; reason: string; httpStatus?: number }
  | { kind: "unknown"; reason: string; httpStatus?: number };

export type PaymentsTokenProvider = (scope: string) => Promise<string>;

export type CreatePaymentIntentInput = {
  expectedPublication?: ExpectedPublication;
  merchantReference: string;
  amountMinor: string;
  currency: "AED";
  clientReference: string;
  idempotencyKey: string;
};

export type ExpectedPaymentIntent = {
  merchantReference: string;
  amountMinor: string;
  currency: "AED";
  clientReference: string;
};

export type CreateRefundInput = {
  paymentId: string;
  amountMinor: string;
  currency: "AED";
  clientReference: string;
  idempotencyKey: string;
  reason?: string;
};

export interface PaymentsServiceClient {
  createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<PaymentsCallResult<PaymentsIntent>>;
  getPaymentIntent(paymentId: string): Promise<PaymentsCallResult<PaymentsIntent>>;
  createRefund(input: CreateRefundInput): Promise<PaymentsCallResult<PaymentsRefund>>;
  getRefund(refundId: string): Promise<PaymentsCallResult<PaymentsRefund>>;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AMOUNT_PATTERN = /^[1-9][0-9]{0,18}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[a-zA-Z0-9._-]{16,200}$/;

export function isPaymentsUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function formatAmountMinor(amountMinor: number) {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new Error("amountMinor must be a positive integer.");
  }

  return String(amountMinor);
}

/**
 * Reads application roles from an Entra access token without trusting it for
 * authorization. Payments verifies the token; this preflight only stops QOS
 * from calling with a token that visibly lacks the role.
 */
export function readTokenRoles(token: string): string[] {
  const payload = token.split(".")[1];
  if (!payload) {
    return [];
  }

  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      roles?: unknown;
    };
    return Array.isArray(claims.roles)
      ? claims.roles.filter((role): role is string => typeof role === "string")
      : [];
  } catch {
    return [];
  }
}

let sharedCredential: TokenCredential | undefined;

export function createManagedIdentityTokenProvider(
  credential?: TokenCredential,
): PaymentsTokenProvider {
  return async (scope) => {
    const resolved = credential ?? (sharedCredential ??= new DefaultAzureCredential());
    const token = await resolved.getToken(scope);
    if (!token?.token) {
      throw new Error("Payments access token was not issued.");
    }

    return token.token;
  };
}

export function isRedirectAllowed(value: unknown, allowedHosts: readonly string[]) {
  if (typeof value !== "string") {
    return false;
  }

  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      allowedHosts.includes(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

export type PaymentsIntentMismatch =
  | "amount_mismatch"
  | "currency_mismatch"
  | "merchant_mismatch"
  | "client_reference_mismatch";

/**
 * Compares an authenticated Payments read with the QOS obligation. Amounts are
 * compared as exact decimal minor-unit strings, never as numbers.
 */
export function findPaymentsIntentMismatch(
  intent: Pick<PaymentsIntent, "amountMinor" | "currency" | "merchantId" | "clientReference">,
  expected: ExpectedPaymentIntent,
): PaymentsIntentMismatch | null {
  if (intent.amountMinor !== expected.amountMinor) return "amount_mismatch";
  if (intent.currency !== expected.currency) return "currency_mismatch";
  if (intent.merchantId !== expected.merchantReference) return "merchant_mismatch";
  if (intent.clientReference !== expected.clientReference) return "client_reference_mismatch";
  return null;
}

function readIntent(body: unknown, allowedHosts: readonly string[]): PaymentsIntent | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }

  const data = body as Record<string, unknown>;
  const status = data.status;
  if (
    !isPaymentsUuid(data.id) ||
    typeof data.merchant_id !== "string" ||
    typeof data.amount_minor !== "string" ||
    !AMOUNT_PATTERN.test(data.amount_minor) ||
    typeof data.currency !== "string" ||
    !CURRENCY_PATTERN.test(data.currency) ||
    data.provider !== "stripe" ||
    typeof data.client_reference !== "string" ||
    typeof status !== "string" ||
    !(PAYMENTS_STATUSES as readonly string[]).includes(status)
  ) {
    return null;
  }

  let redirectUrl: string | null = null;
  const nextAction = data.next_action;
  if (nextAction !== undefined && nextAction !== null) {
    if (typeof nextAction !== "object") {
      return null;
    }

    const action = nextAction as Record<string, unknown>;
    if (action.type !== "redirect" || !isRedirectAllowed(action.url, allowedHosts)) {
      return null;
    }

    redirectUrl = action.url as string;
  }

  return {
    id: data.id,
    merchantId: data.merchant_id as string,
    amountMinor: data.amount_minor as string,
    currency: data.currency as string,
    clientReference: data.client_reference as string,
    status: status as PaymentsStatus,
    redirectUrl,
  };
}

function readRefund(body: unknown): PaymentsRefund | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }

  const data = body as Record<string, unknown>;
  const status = data.status;
  if (
    !isPaymentsUuid(data.id) ||
    !isPaymentsUuid(data.payment_id) ||
    typeof data.amount_minor !== "string" ||
    !AMOUNT_PATTERN.test(data.amount_minor) ||
    typeof data.currency !== "string" ||
    !CURRENCY_PATTERN.test(data.currency) ||
    typeof status !== "string" ||
    !(PAYMENTS_REFUND_STATUSES as readonly string[]).includes(status)
  ) {
    return null;
  }

  return {
    id: data.id,
    paymentId: data.payment_id,
    amountMinor: data.amount_minor,
    currency: data.currency,
    status: status as PaymentsRefundStatus,
  };
}

/** Refunds are compared by exact strings, like payments; AED is the only QOS currency. */
export function refundMatches(
  refund: PaymentsRefund,
  expected: { paymentId: string; amountMinor: string; currency: "AED" },
) {
  return (
    refund.paymentId === expected.paymentId &&
    refund.amountMinor === expected.amountMinor &&
    refund.currency === expected.currency
  );
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * 503 bodies that mean Payments refused before storing anything or calling the
 * provider. For a create this proves nothing about an earlier request with the
 * same idempotency key, so callers only release an obligation on a first send.
 */
function disabledGateReason(body: unknown) {
  if (typeof body !== "object" || body === null) {
    return null;
  }

  const data = body as Record<string, unknown>;
  if (data.code === "PAYMENTS_NOT_ENABLED") {
    return "payments_not_enabled";
  }
  if (data.error === "authorization_unavailable" || data.error === "new_checkouts_disabled") {
    return data.error;
  }
  return null;
}

type PaymentsDependencies = { getToken?: PaymentsTokenProvider; fetch?: typeof fetch };

function transport(config: PaymentsServiceApiConfig, deps: PaymentsDependencies) {
  const getToken = deps.getToken ?? createManagedIdentityTokenProvider();
  const request = deps.fetch ?? fetch;

  async function authorize(role: PaymentsRole) {
    let token: string;
    try {
      token = await getToken(config.tokenScope);
    } catch {
      return { kind: "rejected" as const, reason: "token_unavailable" };
    }

    if (!readTokenRoles(token).includes(role)) {
      return { kind: "rejected" as const, reason: `missing_role:${role}` };
    }

    return { kind: "ok" as const, token };
  }

  async function send(
    method: "GET" | "POST",
    path: string,
    token: string,
    options: { body?: unknown; idempotencyKey?: string } = {},
  ) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "X-Request-ID": randomUUID(),
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    return request(new URL(path, config.baseUrl), {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    });
  }

  return { authorize, send };
}

export type ManifestAccess = "unavailable" | "denied" | "incompatible" | "supported";

// A manifest describes adapter capabilities only. It cannot establish merchant entitlement.
export async function checkSandboxManifest(
  config: PaymentsServiceApiConfig, deps: PaymentsDependencies = {},
): Promise<ManifestAccess> {
  const { authorize, send } = transport(config, deps);
  const auth = await authorize("Payments.Read");
  if (auth.kind !== "ok") return auth.reason === "token_unavailable" ? "unavailable" : "denied";
  try {
    const response = await send("GET", "/v1/provider-manifests/stripe", auth.token);
    if (response.status === 401 || response.status === 403) return "denied";
    if (response.status !== 200) return "unavailable";
    const manifest = await response.json();
    if (manifest?.contract !== "payments.provider-manifest" || manifest.contract_version !== "1" ||
        manifest.provider !== "stripe" || !Number.isSafeInteger(manifest.manifest_version) ||
        manifest.manifest_version < 1) return "unavailable";
    return manifest.status === "sandbox_enabled" && Array.isArray(manifest.modes) &&
      manifest.modes.includes("sandbox") && manifest.operations?.initiate === "supported" &&
      manifest.capabilities?.hosted_redirect === "supported" &&
      manifest.methods?.confirmation === "confirmed" && Array.isArray(manifest.methods.values) &&
      manifest.methods.values.includes("card") && manifest.currencies?.confirmation === "confirmed" &&
      Array.isArray(manifest.currencies.values) &&
      manifest.currencies.values.some((item: { code?: unknown; exponent?: unknown } | null) =>
        item?.code === "AED" && item.exponent === 2) ? "supported" : "incompatible";
  } catch {
    return "unavailable";
  }
}

export function createPaymentsServiceClient(
  config: PaymentsServiceApiConfig,
  deps: PaymentsDependencies = {},
): PaymentsServiceClient {
  const { authorize, send } = transport(config, deps);
  return {
    async createPaymentIntent(input) {
      if (
        !IDEMPOTENCY_KEY_PATTERN.test(input.idempotencyKey) ||
        !AMOUNT_PATTERN.test(input.amountMinor) ||
        input.currency !== "AED"
      ) {
        return { kind: "rejected", reason: "invalid_request" };
      }

      const auth = await authorize("Payments.Create");
      if (auth.kind !== "ok") {
        return auth;
      }

      let response: Response;
      try {
        response = await send("POST", "/v1/payment-intents", auth.token, {
          idempotencyKey: input.idempotencyKey,
          body: {
            ...(input.expectedPublication && { expected_publication: input.expectedPublication }),
            merchant_id: input.merchantReference,
            amount_minor: input.amountMinor,
            currency: input.currency,
            provider: "stripe",
            client_reference: input.clientReference,
          },
        });
      } catch {
        return { kind: "unknown", reason: "transport" };
      }

      const body = await readJson(response);
      if (response.status === 200 || response.status === 201) {
        const intent = readIntent(body, config.allowedRedirectHosts);
        return intent && !findPaymentsIntentMismatch(intent, input)
          ? { kind: "ok", value: intent }
          : { kind: "unknown", reason: "response_mismatch", httpStatus: response.status };
      }

      const gate = response.status === 503 ? disabledGateReason(body) : null;
      if (gate) {
        return { kind: "rejected", reason: gate, httpStatus: 503 };
      }

      if ([400, 401, 403, 422, 429].includes(response.status)) {
        return {
          kind: "rejected",
          reason: response.status === 403 ? "forbidden" : `http_${response.status}`,
          httpStatus: response.status,
        };
      }

      return { kind: "unknown", reason: `http_${response.status}`, httpStatus: response.status };
    },

    async getPaymentIntent(paymentId) {
      if (!isPaymentsUuid(paymentId)) {
        return { kind: "rejected", reason: "invalid_request" };
      }

      const auth = await authorize("Payments.Read");
      if (auth.kind !== "ok") {
        return auth;
      }

      let response: Response;
      try {
        response = await send(
          "GET",
          `/v1/payment-intents/${encodeURIComponent(paymentId)}`,
          auth.token,
        );
      } catch {
        return { kind: "unknown", reason: "transport" };
      }

      const body = await readJson(response);
      if (response.status === 200) {
        const intent = readIntent(body, config.allowedRedirectHosts);
        return intent && intent.id === paymentId
          ? { kind: "ok", value: intent }
          : { kind: "unknown", reason: "response_mismatch", httpStatus: 200 };
      }

      return {
        kind: response.status >= 500 ? "unknown" : "rejected",
        reason: `http_${response.status}`,
        httpStatus: response.status,
      };
    },

    async createRefund(input) {
      if (
        !isPaymentsUuid(input.paymentId) ||
        !IDEMPOTENCY_KEY_PATTERN.test(input.idempotencyKey) ||
        !AMOUNT_PATTERN.test(input.amountMinor) ||
        input.currency !== "AED"
      ) {
        return { kind: "rejected", reason: "invalid_request" };
      }

      const auth = await authorize("Payments.Refund");
      if (auth.kind !== "ok") {
        return auth;
      }

      let response: Response;
      try {
        response = await send(
          "POST",
          `/v1/payment-intents/${encodeURIComponent(input.paymentId)}/refunds`,
          auth.token,
          {
            idempotencyKey: input.idempotencyKey,
            body: {
              amount_minor: input.amountMinor,
              client_reference: input.clientReference,
              ...(input.reason ? { reason: input.reason } : {}),
            },
          },
        );
      } catch {
        return { kind: "unknown", reason: "transport" };
      }

      const body = await readJson(response);
      if (response.status === 200 || response.status === 201 || response.status === 202) {
        const refund = readRefund(body);
        return refund && refundMatches(refund, input)
          ? { kind: "ok", value: refund }
          : { kind: "unknown", reason: "response_mismatch", httpStatus: response.status };
      }

      const gate = response.status === 503 ? disabledGateReason(body) : null;
      if (gate && gate !== "new_checkouts_disabled") {
        return { kind: "rejected", reason: gate, httpStatus: 503 };
      }

      if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
        return {
          kind: "rejected",
          reason: response.status === 403 ? "forbidden" : `http_${response.status}`,
          httpStatus: response.status,
        };
      }

      return { kind: "unknown", reason: `http_${response.status}`, httpStatus: response.status };
    },

    async getRefund(refundId) {
      if (!isPaymentsUuid(refundId)) {
        return { kind: "rejected", reason: "invalid_request" };
      }

      const auth = await authorize("Payments.Read");
      if (auth.kind !== "ok") {
        return auth;
      }

      let response: Response;
      try {
        response = await send("GET", `/v1/refunds/${encodeURIComponent(refundId)}`, auth.token);
      } catch {
        return { kind: "unknown", reason: "transport" };
      }

      const body = await readJson(response);
      if (response.status === 200) {
        const refund = readRefund(body);
        return refund && refund.id === refundId
          ? { kind: "ok", value: refund }
          : { kind: "unknown", reason: "response_mismatch", httpStatus: 200 };
      }

      return {
        kind: response.status >= 500 ? "unknown" : "rejected",
        reason: `http_${response.status}`,
        httpStatus: response.status,
      };
    },
  };
}

export type MerchantCardAccess = "enabled" | "disabled" | "denied" | "unavailable";

const methodList = z.strictObject({
  methods: z.array(z.strictObject({
    provider: z.enum(["stripe", "paynow"]),
    method_code: z.string().min(1),
    availability: z.enum(["enabled", "disabled"]),
  })),
});

/** A current configuration check only. Payment creation still enforces its own authorization. */
export async function checkMerchantCard(
  config: PaymentsServiceApiConfig, reference: string | null, deps: PaymentsDependencies = {},
): Promise<MerchantCardAccess> {
  if (!reference?.trim() || [...reference].length > 128 || reference.includes("\0")) return "unavailable";
  const { authorize, send } = transport(config, deps);
  const auth = await authorize("Payments.Read");
  if (auth.kind !== "ok") return auth.reason === "token_unavailable" ? "unavailable" : "denied";
  try {
    const query = new URLSearchParams({ merchant_id: reference, currency: "AED" });
    const response = await send("GET", "/v1/payment-methods?" + query, auth.token);
    if (response.status === 401 || response.status === 403) return "denied";
    if (response.status !== 200) return "unavailable";
    const parsed = methodList.safeParse(await readJson(response));
    if (!parsed.success) return "unavailable";
    const cards = parsed.data.methods.filter(m => m.provider === "stripe" && m.method_code === "card");
    if (cards.length > 1) return "unavailable";
    return cards[0]?.availability === "enabled" ? "enabled" : "disabled";
  } catch {
    return "unavailable";
  }
}

export type StripeRead = "verified" | "unverified" | "denied" | "unavailable";

const stripeReadResponse = z.strictObject({ access: z.enum(["verified", "unverified"]) });

export async function checkStripeSandboxRead(
  config: PaymentsServiceApiConfig,
  binding: { merchantReference: string | null; merchantId: string | null; providerAccountId: string | null },
  deps: PaymentsDependencies = {},
): Promise<StripeRead> {
  const { merchantReference, merchantId, providerAccountId } = binding;
  if (!merchantReference?.trim() || !merchantId || !providerAccountId) return "unavailable";
  const { authorize, send } = transport(config, deps);
  const auth = await authorize("Payments.Read");
  if (auth.kind !== "ok") return auth.reason === "token_unavailable" ? "unavailable" : "denied";
  try {
    const response = await send("POST", "/v1/payment-methods/check-access", auth.token, { body: {
      merchant_id: merchantReference, expected_merchant_id: merchantId, expected_provider_account_id: providerAccountId,
      provider: "stripe", currency: "AED",
    } });
    if (response.status === 401 || response.status === 403) return "denied";
    if (response.status !== 200) return "unavailable";
    const parsed = stripeReadResponse.safeParse(await readJson(response));
    return parsed.success ? parsed.data.access : "unavailable";
  } catch {
    return "unavailable";
  }
}

const publicationMatch = z.strictObject({ matches: z.literal(true) });

export async function checkPublication(
  config: PaymentsServiceApiConfig, reference: string, expected: ExpectedPublication,
  deps: PaymentsDependencies = {},
) {
  if (!reference.trim() || expected.application_id !== config.applicationId) return false;
  try {
    const { authorize, send } = transport(config, deps);
    const auth = await authorize("Payments.Read");
    if (auth.kind !== "ok") return false;
    const response = await send("POST", "/v1/payment-methods/check-publication", auth.token, {
      body: { merchant_id: reference, provider: "stripe", expected_publication: expected },
    });
    return response.status === 200 && publicationMatch.safeParse(await readJson(response)).success;
  } catch {
    return false;
  }
}
