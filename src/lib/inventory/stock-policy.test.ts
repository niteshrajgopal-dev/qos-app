import { describe, expect, it } from "vitest";

import {
  assertDirection,
  assertEffectiveTimeAccepted,
  assertKindPermitted,
  classifyEffectiveTime,
  STOCK_KIND_RULES,
  STOCK_OPERATION_KINDS,
  STOCK_POLICY,
  STOCK_SOURCE_FEEDS,
  valueLine,
  valuePosition,
  wouldGoNegative,
} from "@/lib/inventory/stock-policy";

const micros = (value: number) => BigInt(Math.round(value * 1_000_000));

function rejection(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    const typed = error as { statusCode?: number; code?: string; field?: string };
    return { statusCode: typed.statusCode, code: typed.code, field: typed.field };
  }
  throw new Error("expected a rejection");
}

describe("effective time policy (backdating undecided)", () => {
  const recorded = new Date("2026-12-04T10:00:00Z"); // 14:00 in Dubai

  it("accepts the recording time and earlier times on the same branch business day", () => {
    expect(classifyEffectiveTime(recorded, recorded, "Asia/Dubai")).toBe("accepted");
    // 00:00 Dubai is 20:00 UTC the previous calendar day.
    expect(classifyEffectiveTime(new Date("2026-12-03T20:00:00Z"), recorded, "Asia/Dubai")).toBe("accepted");
  });

  it("refuses an earlier business day in the branch time zone, even when the UTC date is the same", () => {
    expect(classifyEffectiveTime(new Date("2026-12-03T19:59:59Z"), recorded, "Asia/Dubai")).toBe("backdated");
    expect(classifyEffectiveTime(new Date("2026-11-01T10:00:00Z"), recorded, "Asia/Dubai")).toBe("backdated");
    // Both instants are 4 December in UTC; in Auckland they are 4 and 5 December.
    expect(classifyEffectiveTime(new Date("2026-12-04T00:30:00Z"), new Date("2026-12-04T23:00:00Z"), "Pacific/Auckland")).toBe(
      "backdated",
    );
  });

  it("allows two minutes of clock skew and refuses anything later", () => {
    expect(classifyEffectiveTime(new Date(recorded.getTime() + 120_000), recorded, "Asia/Dubai")).toBe("accepted");
    expect(classifyEffectiveTime(new Date(recorded.getTime() + 120_001), recorded, "Asia/Dubai")).toBe("future");
  });

  it("answers backdating with an explicit unresolved-policy conflict, not an acceptance", () => {
    expect(rejection(() => assertEffectiveTimeAccepted(new Date("2026-12-01T10:00:00Z"), recorded, "Asia/Dubai"))).toEqual({
      statusCode: 409,
      code: "backdate_policy_unresolved",
      field: "effectiveAt",
    });
    expect(rejection(() => assertEffectiveTimeAccepted(new Date("2026-12-05T10:00:00Z"), recorded, "Asia/Dubai"))).toEqual({
      statusCode: 400,
      code: "effective_time_in_future",
      field: "effectiveAt",
    });
  });
});

describe("negative stock policy (undecided, so refused)", () => {
  it("refuses an outbound movement that overdraws at its effective time", () => {
    expect(wouldGoNegative({ balanceAtEffective: micros(2), minLaterRunning: null, delta: micros(-2) })).toBe(false);
    expect(wouldGoNegative({ balanceAtEffective: micros(2), minLaterRunning: null, delta: micros(-2.000001) })).toBe(true);
  });

  it("refuses an earlier outbound movement that would overdraw a later point in the position", () => {
    // Balance 5 at the effective time, but a later issue already took the running balance down to 1.
    expect(wouldGoNegative({ balanceAtEffective: micros(5), minLaterRunning: micros(1), delta: micros(-2) })).toBe(true);
    expect(wouldGoNegative({ balanceAtEffective: micros(5), minLaterRunning: micros(2), delta: micros(-2) })).toBe(false);
  });

  it("never refuses an inbound movement", () => {
    expect(wouldGoNegative({ balanceAtEffective: micros(-1), minLaterRunning: micros(-1), delta: micros(1) })).toBe(false);
  });
});

describe("valuation policy (method undecided)", () => {
  it("values an inbound line exactly from the source document cost", () => {
    expect(valueLine(micros(1.333), micros(2.555), "lines.0.unitCost")).toEqual({
      valueStatus: "known",
      valueMicros: micros(3.405815),
      unitCostMicros: micros(2.555),
      costSource: "source_document",
    });
    expect(valueLine(micros(4), BigInt(0), "f")).toMatchObject({ valueStatus: "known", valueMicros: BigInt(0) });
  });

  it("marks an inbound line without a cost as missing, never zero", () => {
    expect(valueLine(micros(4), null, "f")).toEqual({ valueStatus: "missing_cost", valueMicros: null, unitCostMicros: null, costSource: null });
  });

  it("routes every outbound line to policy pending and refuses a caller-chosen outbound cost", () => {
    expect(valueLine(micros(-1), null, "f")).toEqual({ valueStatus: "policy_pending", valueMicros: null, unitCostMicros: null, costSource: null });
    expect(rejection(() => valueLine(micros(-1), micros(3), "lines.0.unitCost"))).toEqual({
      statusCode: 409,
      code: "valuation_policy_unresolved",
      field: "lines.0.unitCost",
    });
  });

  it("refuses a value that would need rounding", () => {
    expect(rejection(() => valueLine(micros(0.001), micros(0.0005), "f"))).toMatchObject({
      statusCode: 409,
      code: "value_rounding_policy_unresolved",
    });
  });

  it("totals a position only when every movement is valued", () => {
    expect(valuePosition({ knownValueMicros: micros(10), missingCostCount: 0, policyPendingCount: 0 })).toEqual({
      status: "known",
      valueMicros: micros(10),
    });
    expect(valuePosition({ knownValueMicros: micros(10), missingCostCount: 2, policyPendingCount: 0 })).toEqual({
      status: "missing_cost",
      missingCostCount: 2,
    });
    expect(valuePosition({ knownValueMicros: micros(10), missingCostCount: 1, policyPendingCount: 3 })).toEqual({
      status: "policy_pending",
      policyPendingCount: 3,
      missingCostCount: 1,
    });
  });
});

describe("operation kinds", () => {
  it("fixes each kind's direction and keeps posting to administrators until roles are decided", () => {
    for (const kind of STOCK_OPERATION_KINDS) {
      expect(STOCK_KIND_RULES[kind].roles).toEqual(["administrator"]);
      expect(rejection(() => assertKindPermitted(kind, "user"))).toEqual({
        statusCode: 403,
        code: "posting_not_permitted",
        field: "kind",
      });
      expect(() => assertKindPermitted(kind, "administrator")).not.toThrow();
    }
    expect(() => assertDirection("receipt", micros(1), "q")).not.toThrow();
    expect(rejection(() => assertDirection("receipt", micros(-1), "q"))).toMatchObject({ code: "direction_not_allowed" });
    expect(rejection(() => assertDirection("waste", micros(1), "q"))).toMatchObject({ code: "direction_not_allowed" });
    expect(() => assertDirection("count_adjustment", micros(-1), "q")).not.toThrow();
    expect(() => assertDirection("count_adjustment", micros(1), "q")).not.toThrow();
  });

  it("lists every source feed as not connected, since no stock workflow posts yet", () => {
    expect(STOCK_SOURCE_FEEDS.map((feed) => feed.kind)).toEqual([
      "opening_stock",
      "receipt",
      "waste",
      "count_adjustment",
      "sale_consumption",
    ]);
    expect(STOCK_SOURCE_FEEDS.every((feed) => !feed.connected)).toBe(true);
  });

  it("records which policy rules a posting used", () => {
    expect(STOCK_POLICY.version).toBe("qos-201-interim-1");
    for (const text of [STOCK_POLICY.valuation, STOCK_POLICY.backdating, STOCK_POLICY.negativeStock, STOCK_POLICY.precision]) {
      expect(text).toMatch(/^undecided/);
    }
  });
});
