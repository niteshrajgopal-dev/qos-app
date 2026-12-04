import type { StockOperationKind, StockPolicySnapshot, StockValueStatus } from "@/db/schema";
import { calendarDateInTimeZone } from "@/lib/catalogue/selling-tax-cost";
import { InventoryError } from "@/lib/inventory/errors";
import { MICROS_PER_UNIT } from "@/lib/inventory/quantity-math";

/* QOS-201 posting policy boundary. Pure: no I/O.

   QOS-161 (branch, stock, tax, reporting and posting policies) has not
   recorded an owner decision on valuation method, backdating, negative stock
   or value rounding. Nothing here picks one. Each unresolved case is either
   refused with a stable `*_policy_unresolved` style code or routed to an
   explicit, visible state (an outbound movement's value is "policy pending",
   never zero and never FIFO or weighted average). When QOS-161 records a
   decision, this file is the one place to change, and STOCK_POLICY_VERSION
   moves so every posted operation says which rules it was posted under. */

export const STOCK_POLICY_VERSION = "qos-201-interim-1";

export const STOCK_POLICY: StockPolicySnapshot = {
  version: STOCK_POLICY_VERSION,
  valuation: "undecided: inbound at source document cost or missing; outbound value pending policy",
  backdating: "undecided: effective time must be on the branch's recording day and not in the future",
  negativeStock: "undecided: any posting that takes a position below zero at any time is refused",
  precision: "undecided rounding: quantities and values must be exact in micros or the posting is refused",
};

/** Clock skew allowed between the caller's effective time and the database clock. */
export const FUTURE_TOLERANCE_MS = 2 * 60 * 1000;

export const STOCK_OPERATION_KINDS = [
  "opening_stock",
  "receipt",
  "waste",
  "count_adjustment",
  "sale_consumption",
  "reversal",
] as const satisfies readonly StockOperationKind[];

/** Kinds a source workflow posts through `postStockOperation`; reversal has its own entry point. */
export type SourceStockOperationKind = Exclude<StockOperationKind, "reversal">;

type KindRule = {
  /** Allowed sign of every line's quantity. */
  direction: "in" | "out" | "either";
  /** Source document types this kind may be posted from. */
  sourceTypes: readonly string[];
  /** Roles that may post it. Administrators only until QOS-161 assigns roles per operation. */
  roles: readonly ("administrator" | "user")[];
};

export const STOCK_KIND_RULES: Record<StockOperationKind, KindRule> = {
  opening_stock: { direction: "in", sourceTypes: ["opening_stock_entry", "workbook_import_apply"], roles: ["administrator"] },
  receipt: { direction: "in", sourceTypes: ["stock_receipt"], roles: ["administrator"] },
  waste: { direction: "out", sourceTypes: ["waste_record"], roles: ["administrator"] },
  count_adjustment: { direction: "either", sourceTypes: ["stock_count"], roles: ["administrator"] },
  sale_consumption: { direction: "out", sourceTypes: ["sales_order"], roles: ["administrator"] },
  reversal: { direction: "either", sourceTypes: ["stock_operation"], roles: ["administrator"] },
};

/**
 * Feeds that bring stock movements in, and whether a staff workflow in this
 * codebase posts them yet (opening stock and receipts: QOS-202, waste:
 * QOS-203, counts: QOS-204, sales: QOS-206). A feed that is not connected is
 * shown as such beside balances, so a missing receipt or sales feed is never
 * read as zero movement. Reversals correct posted operations; they are not a feed.
 */
export const STOCK_SOURCE_FEEDS: ReadonlyArray<{ kind: SourceStockOperationKind; connected: boolean }> = [
  { kind: "opening_stock", connected: false },
  { kind: "receipt", connected: false },
  { kind: "waste", connected: false },
  { kind: "count_adjustment", connected: false },
  { kind: "sale_consumption", connected: false },
];

export function isStockOperationKind(value: unknown): value is StockOperationKind {
  return typeof value === "string" && (STOCK_OPERATION_KINDS as readonly string[]).includes(value);
}

export function assertKindPermitted(kind: StockOperationKind, role: "administrator" | "user") {
  if (!STOCK_KIND_RULES[kind].roles.includes(role)) {
    throw new InventoryError("Your role cannot post this stock operation.", 403, "posting_not_permitted", "kind");
  }
}

export function assertDirection(kind: StockOperationKind, quantityMicros: bigint, field: string) {
  const { direction } = STOCK_KIND_RULES[kind];
  if ((direction === "in" && quantityMicros <= BigInt(0)) || (direction === "out" && quantityMicros >= BigInt(0))) {
    throw new InventoryError(
      direction === "in"
        ? "This operation adds stock, so every quantity must be greater than zero."
        : "This operation removes stock, so every quantity must be below zero.",
      400,
      "direction_not_allowed",
      field,
    );
  }
}

export type EffectiveTimeDecision = "accepted" | "future" | "backdated";

/**
 * Backdating is undecided (QOS-161). Until it is, a movement may be effective
 * only on the branch's current business day (its own time zone) at or before
 * the recording time, plus a small clock-skew allowance. Earlier days are
 * refused, not silently accepted; future times are refused.
 */
export function classifyEffectiveTime(effectiveAt: Date, recordedAt: Date, branchTimeZone: string): EffectiveTimeDecision {
  if (effectiveAt.getTime() > recordedAt.getTime() + FUTURE_TOLERANCE_MS) {
    return "future";
  }
  if (calendarDateInTimeZone(effectiveAt, branchTimeZone) < calendarDateInTimeZone(recordedAt, branchTimeZone)) {
    return "backdated";
  }
  return "accepted";
}

export function assertEffectiveTimeAccepted(effectiveAt: Date, recordedAt: Date, branchTimeZone: string) {
  const decision = classifyEffectiveTime(effectiveAt, recordedAt, branchTimeZone);
  if (decision === "future") {
    throw new InventoryError("Stock cannot be posted with a future effective time.", 400, "effective_time_in_future", "effectiveAt");
  }
  if (decision === "backdated") {
    throw new InventoryError(
      "Posting to an earlier business day needs a backdating policy that has not been decided yet.",
      409,
      "backdate_policy_unresolved",
      "effectiveAt",
    );
  }
}

/**
 * Negative stock is undecided (QOS-161), so it is refused: the position must
 * stay at or above zero at the new movement's effective time and at every
 * later movement once this delta is applied.
 */
export function wouldGoNegative(input: { balanceAtEffective: bigint; minLaterRunning: bigint | null; delta: bigint }): boolean {
  if (input.delta >= BigInt(0)) {
    return false;
  }
  if (input.balanceAtEffective + input.delta < BigInt(0)) {
    return true;
  }
  return input.minLaterRunning !== null && input.minLaterRunning + input.delta < BigInt(0);
}

export type LineValuation = {
  valueStatus: StockValueStatus;
  valueMicros: bigint | null;
  unitCostMicros: bigint | null;
  costSource: "source_document" | null;
};

/**
 * Valuation is undecided (QOS-161: FIFO, weighted average or another method).
 * An inbound line carries the source document's cost when it has one, and is
 * `missing_cost` otherwise (never zero, never a reference cost). An outbound
 * line's value depends on the method, so it is `policy_pending`; a caller
 * cost on an outbound line would be choosing a method, so it is refused.
 * A value that is not exact in micros needs a rounding rule, so it is refused.
 */
export function valueLine(enteredQuantityMicros: bigint, unitCostMicros: bigint | null, field: string): LineValuation {
  if (enteredQuantityMicros < BigInt(0)) {
    if (unitCostMicros !== null) {
      throw new InventoryError(
        "Stock going out cannot carry a cost until a valuation method is decided.",
        409,
        "valuation_policy_unresolved",
        field,
      );
    }
    return { valueStatus: "policy_pending", valueMicros: null, unitCostMicros: null, costSource: null };
  }
  if (unitCostMicros === null) {
    return { valueStatus: "missing_cost", valueMicros: null, unitCostMicros: null, costSource: null };
  }
  const product = enteredQuantityMicros * unitCostMicros;
  if (product % MICROS_PER_UNIT !== BigInt(0)) {
    throw new InventoryError(
      "This quantity and cost give a value with more than 6 decimal places. A rounding rule has not been decided yet.",
      409,
      "value_rounding_policy_unresolved",
      field,
    );
  }
  return { valueStatus: "known", valueMicros: product / MICROS_PER_UNIT, unitCostMicros, costSource: "source_document" };
}

export type PositionValuation =
  | { status: "known"; valueMicros: bigint }
  | { status: "missing_cost"; missingCostCount: number }
  | { status: "policy_pending"; policyPendingCount: number; missingCostCount: number };

/**
 * A position's value up to a cutoff. Only when every movement in it is valued
 * is there a total; one outbound movement makes the remaining value depend on
 * the undecided method, and one inbound line without a cost makes it unknown.
 */
export function valuePosition(input: {
  knownValueMicros: bigint;
  missingCostCount: number;
  policyPendingCount: number;
}): PositionValuation {
  if (input.policyPendingCount > 0) {
    return { status: "policy_pending", policyPendingCount: input.policyPendingCount, missingCostCount: input.missingCostCount };
  }
  if (input.missingCostCount > 0) {
    return { status: "missing_cost", missingCostCount: input.missingCostCount };
  }
  return { status: "known", valueMicros: input.knownValueMicros };
}
