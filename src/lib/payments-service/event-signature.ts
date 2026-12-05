import { createHmac, timingSafeEqual } from "node:crypto";

export const PAYMENTS_EVENT_TOLERANCE_SECONDS = 300;

const EVENT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIMESTAMP_PATTERN = /^(0|[1-9][0-9]*)$/;
const SIGNATURE_PATTERN =
  /^v1,[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=( v1,[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=)?$/;

export class PaymentsEventSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaymentsEventSignatureError";
  }
}

/**
 * Parses the vault value for one destination: one Standard Webhooks secret, or
 * two separated by whitespace during a planned key rotation.
 */
export function parseEventSigningKeys(value: string | undefined): Buffer[] {
  const entries = value?.trim().split(/\s+/).filter(Boolean) ?? [];
  if (entries.length < 1 || entries.length > 2) {
    throw new PaymentsEventSignatureError("Event signing secret is not configured.");
  }

  return entries.map((entry) => {
    if (!entry.startsWith("whsec_")) {
      throw new PaymentsEventSignatureError("Event signing secret must use the whsec_ format.");
    }

    const key = Buffer.from(entry.slice("whsec_".length), "base64");
    if (key.byteLength !== 32) {
      throw new PaymentsEventSignatureError("Event signing secret must decode to 32 bytes.");
    }

    return key;
  });
}

export type PaymentsEventHeaders = {
  webhookId: string | null;
  webhookTimestamp: string | null;
  webhookSignature: string | null;
};

export function readPaymentsEventHeaders(headers: Headers): PaymentsEventHeaders {
  return {
    webhookId: headers.get("webhook-id"),
    webhookTimestamp: headers.get("webhook-timestamp"),
    webhookSignature: headers.get("webhook-signature"),
  };
}

export function signPaymentsEvent(
  key: Buffer,
  eventId: string,
  timestamp: number,
  rawBody: Buffer,
) {
  return (
    "v1," +
    createHmac("sha256", key)
      .update(`${eventId}.${timestamp}.`)
      .update(rawBody)
      .digest("base64")
  );
}

/**
 * Verifies the exact body bytes before any JSON parsing. Repeated headers
 * arrive comma-joined from the Fetch API and fail the strict patterns.
 */
export function verifyPaymentsEventSignature(input: {
  rawBody: Buffer;
  headers: PaymentsEventHeaders;
  keys: readonly Buffer[];
  nowSeconds?: number;
}): { eventId: string; timestamp: number } {
  const { webhookId, webhookTimestamp, webhookSignature } = input.headers;

  if (!webhookId || !EVENT_ID_PATTERN.test(webhookId)) {
    throw new PaymentsEventSignatureError("Missing or invalid webhook-id header.");
  }

  if (!webhookTimestamp || !TIMESTAMP_PATTERN.test(webhookTimestamp)) {
    throw new PaymentsEventSignatureError("Missing or invalid webhook-timestamp header.");
  }

  if (!webhookSignature || !SIGNATURE_PATTERN.test(webhookSignature)) {
    throw new PaymentsEventSignatureError("Missing or invalid webhook-signature header.");
  }

  const timestamp = Number(webhookTimestamp);
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (
    !Number.isSafeInteger(timestamp) ||
    Math.abs(now - timestamp) > PAYMENTS_EVENT_TOLERANCE_SECONDS
  ) {
    throw new PaymentsEventSignatureError("webhook-timestamp is outside the accepted window.");
  }

  const presented = webhookSignature
    .split(" ")
    .map((entry) => Buffer.from(entry.slice(3), "base64"));

  const matched = input.keys.some((key) => {
    const expected = createHmac("sha256", key)
      .update(`${webhookId}.${webhookTimestamp}.`)
      .update(input.rawBody)
      .digest();
    return presented.some(
      (candidate) =>
        candidate.byteLength === expected.byteLength &&
        timingSafeEqual(candidate, expected),
    );
  });

  if (!matched) {
    throw new PaymentsEventSignatureError("Invalid Payments event signature.");
  }

  return { eventId: webhookId, timestamp };
}
