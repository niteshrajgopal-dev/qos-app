import { describe, expect, it } from "vitest";

import {
  parseEventSigningKeys,
  PaymentsEventSignatureError,
  signPaymentsEvent,
  verifyPaymentsEventSignature,
} from "@/lib/payments-service/event-signature";

// Public test vector from payments-platform examples/events (ADR-0002), including the final LF.
const VECTOR_BODY = Buffer.from(
  `{
  "event_id": "49f8c49b-72b1-4761-9a0f-66d84ab101df",
  "event_type": "payment.status_changed",
  "event_version": "1",
  "application_id": "2892f474-3a95-4a48-b47d-6c5de846fd0a",
  "merchant_id": "ae398875-a612-4a96-9e9b-47695da58dc0",
  "payment_id": "d1e2b01b-c495-435d-9166-4a327893f0a2",
  "status": "succeeded",
  "occurred_at": "2026-11-29T10:00:00Z"
}
`,
  "utf8",
);
const VECTOR_KEY = Buffer.from(
  "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  "hex",
);
const VECTOR_ID = "49f8c49b-72b1-4761-9a0f-66d84ab101df";
const VECTOR_TIMESTAMP = 1795946460;
const VECTOR_SIGNATURE = "v1,5DaDFiiPAk7Mzy+zfI2lRXRlKa5S62XovPNkB7NRGq0=";

function headers(signature: string, timestamp = VECTOR_TIMESTAMP, id = VECTOR_ID) {
  return {
    webhookId: id,
    webhookTimestamp: String(timestamp),
    webhookSignature: signature,
  };
}

describe("Payments event signature (Standard Webhooks v1)", () => {
  it("reproduces the published Payments signing vector", () => {
    expect(signPaymentsEvent(VECTOR_KEY, VECTOR_ID, VECTOR_TIMESTAMP, VECTOR_BODY)).toBe(
      VECTOR_SIGNATURE,
    );
  });

  it("accepts the vector inside the window, including the 300 second boundary", () => {
    for (const offset of [0, 300, -300]) {
      expect(
        verifyPaymentsEventSignature({
          rawBody: VECTOR_BODY,
          headers: headers(VECTOR_SIGNATURE),
          keys: [VECTOR_KEY],
          nowSeconds: VECTOR_TIMESTAMP + offset,
        }),
      ).toEqual({ eventId: VECTOR_ID, timestamp: VECTOR_TIMESTAMP });
    }
  });

  it("rejects a valid signature 301 seconds either side of its timestamp", () => {
    expect(() =>
      verifyPaymentsEventSignature({
        rawBody: VECTOR_BODY,
        headers: headers(VECTOR_SIGNATURE),
        keys: [VECTOR_KEY],
        nowSeconds: VECTOR_TIMESTAMP + 301,
      }),
    ).toThrow(/outside the accepted window/);
    expect(() =>
      verifyPaymentsEventSignature({
        rawBody: VECTOR_BODY,
        headers: headers(VECTOR_SIGNATURE),
        keys: [VECTOR_KEY],
        nowSeconds: VECTOR_TIMESTAMP - 301,
      }),
    ).toThrow(/outside the accepted window/);
  });

  it("rejects altered bytes, a different key and a mismatched webhook-id", () => {
    const altered = Buffer.from(VECTOR_BODY.toString("utf8").replace("succeeded", "failed"));
    const otherKey = Buffer.alloc(32, 7);

    expect(() =>
      verifyPaymentsEventSignature({
        rawBody: altered,
        headers: headers(VECTOR_SIGNATURE),
        keys: [VECTOR_KEY],
        nowSeconds: VECTOR_TIMESTAMP,
      }),
    ).toThrow(PaymentsEventSignatureError);

    expect(() =>
      verifyPaymentsEventSignature({
        rawBody: VECTOR_BODY,
        headers: headers(VECTOR_SIGNATURE),
        keys: [otherKey],
        nowSeconds: VECTOR_TIMESTAMP,
      }),
    ).toThrow(/Invalid Payments event signature/);

    expect(() =>
      verifyPaymentsEventSignature({
        rawBody: VECTOR_BODY,
        headers: headers(VECTOR_SIGNATURE, VECTOR_TIMESTAMP, "00000000-0000-4000-8000-000000000000"),
        keys: [VECTOR_KEY],
        nowSeconds: VECTOR_TIMESTAMP,
      }),
    ).toThrow(/Invalid Payments event signature/);
  });

  it("rejects missing, repeated or malformed headers before computing a MAC", () => {
    const base = { rawBody: VECTOR_BODY, keys: [VECTOR_KEY], nowSeconds: VECTOR_TIMESTAMP };
    expect(() =>
      verifyPaymentsEventSignature({ ...base, headers: { ...headers(VECTOR_SIGNATURE), webhookId: null } }),
    ).toThrow(/webhook-id/);
    expect(() =>
      verifyPaymentsEventSignature({
        ...base,
        headers: { ...headers(VECTOR_SIGNATURE), webhookTimestamp: "1795946460, 1795946460" },
      }),
    ).toThrow(/webhook-timestamp/);
    expect(() =>
      verifyPaymentsEventSignature({
        ...base,
        headers: headers(`${VECTOR_SIGNATURE}, ${VECTOR_SIGNATURE}`),
      }),
    ).toThrow(/webhook-signature/);
  });

  it("accepts either key during rotation and either presented MAC", () => {
    const newKey = Buffer.alloc(32, 9);
    const newSignature = signPaymentsEvent(newKey, VECTOR_ID, VECTOR_TIMESTAMP, VECTOR_BODY);

    expect(
      verifyPaymentsEventSignature({
        rawBody: VECTOR_BODY,
        headers: headers(`${newSignature} ${VECTOR_SIGNATURE}`),
        keys: [VECTOR_KEY],
        nowSeconds: VECTOR_TIMESTAMP,
      }).eventId,
    ).toBe(VECTOR_ID);

    expect(
      verifyPaymentsEventSignature({
        rawBody: VECTOR_BODY,
        headers: headers(newSignature),
        keys: [VECTOR_KEY, newKey],
        nowSeconds: VECTOR_TIMESTAMP,
      }).eventId,
    ).toBe(VECTOR_ID);
  });

  it("parses one or two whsec_ secrets of exactly 32 bytes", () => {
    const secret = `whsec_${VECTOR_KEY.toString("base64")}`;
    expect(parseEventSigningKeys(secret)).toEqual([VECTOR_KEY]);
    expect(parseEventSigningKeys(`${secret} ${secret}`)).toHaveLength(2);
    expect(() => parseEventSigningKeys(undefined)).toThrow(/not configured/);
    expect(() => parseEventSigningKeys(VECTOR_KEY.toString("base64"))).toThrow(/whsec_/);
    expect(() => parseEventSigningKeys(`whsec_${Buffer.alloc(16).toString("base64")}`)).toThrow(
      /32 bytes/,
    );
    expect(() => parseEventSigningKeys(`${secret} ${secret} ${secret}`)).toThrow();
  });
});
