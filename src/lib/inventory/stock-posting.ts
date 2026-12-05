import { and, asc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import { createHash } from "node:crypto";

import type { DbClient } from "@/db/client";
import {
  inventoryItemConversions,
  type InventoryItemRecord,
  inventoryItems,
  type InventoryUnitRecord,
  type InventoryWarehouseRecord,
  inventoryWarehouses,
  type LocationRecord,
  locations,
  staffLocationScopes,
  staffMemberships,
  type StockConversionSnapshot,
  stockMovements,
  type StockOperationKind,
  type StockOperationRecord,
  stockOperations,
  type StockValueStatus,
  tenants,
} from "@/db/schema";
import { recordTenantAuditEventInTx } from "@/lib/audit/tenant-audit";
import { calendarDateInTimeZone, majorToMicrosExact } from "@/lib/catalogue/selling-tax-cost";
import { buildItemGraph, findPath, type GraphUnit } from "@/lib/inventory/conversion-graph";
import { InventoryConflictError, InventoryDetailError, InventoryError } from "@/lib/inventory/errors";
import { assertQuantityPrecision, microsToDecimalString, toExactDecimalString } from "@/lib/inventory/quantity-math";
import { asBody, loadTenantUnitsInTx, loadUnitByPublicIdInTx, shortRandomHex, uniqueViolationConstraint } from "@/lib/inventory/shared";
import { databaseNow, loadOperationViewInTx, type StockOperationView } from "@/lib/inventory/stock-ledger";
import {
  assertDirection,
  assertEffectiveTimeAccepted,
  assertKindPermitted,
  isStockOperationKind,
  type SourceStockOperationKind,
  STOCK_KIND_RULES,
  STOCK_POLICY,
  valueLine,
  wouldGoNegative,
} from "@/lib/inventory/stock-policy";
import type { ActiveStaffMembership } from "@/lib/staff/auth";
import {
  ALL_BRANCHES,
  assertOperationalBranch,
  assertWarehouseBelongsToBranch,
  type PermittedBranch,
} from "@/lib/staff/branch-context";
import { withTenantContext } from "@/lib/tenant/context";

/* QOS-201 stock posting service: the only write path into the stock ledger.

   One logical stock operation posts exactly once. Everything it writes (the
   operation, its movements and the audit event) is one transaction, so the
   commit is the recovery boundary: a crash before commit leaves nothing,
   and after commit the operation exists in full. The tenant-wide
   idempotency key and the (source type, source id) pair are unique in the
   database. A retry with the same key and the same request returns the
   original result (`replayed: true`); a concurrent duplicate waits on the
   unique index and then returns the same result; the same key with a
   different request is refused.

   Every identity is resolved on the server inside the transaction: the
   membership (still active, role from the database), one permitted branch
   (never All Branches), an active warehouse of that branch, active items
   with a storage unit, active units that convert to it, and the source
   document's branch. Quantities are converted to the storage unit with the
   item's rules live on the effective business date and frozen on the row.
   Valuation, backdating, negative stock and rounding follow
   stock-policy.ts, which refuses or routes every case QOS-161 has not
   decided. Positions are serialised with a transaction advisory lock per
   (warehouse, item), so concurrent postings cannot jointly overdraw stock.

   Source workflows (QOS-202 opening stock and receipts, QOS-203 waste,
   QOS-204 counts, QOS-206 sales) write and lock their own source document
   and call `postStockOperationInTx` in the same transaction, passing the
   source they loaded. Nothing in the browser can post: there is no route
   for it in this leaf, and no balance is stored to edit. */

export const MAX_STOCK_LINES = 200;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,200}$/;
const SOURCE_TYPE = /^[a-z][a-z0-9_]{1,47}$/;
const SIGNED_DECIMAL = /^-?\d+(?:\.\d+)?$/;

export type StockPostingResult = { operation: StockOperationView; replayed: boolean };

type PostingActor = { subject: string; role: "administrator" | "user"; membershipId: string };

type PreparedLine = {
  item: InventoryItemRecord;
  storageUnitId: string;
  quantityMicros: bigint;
  enteredQuantityMicros: bigint;
  enteredUnitId: string;
  enteredUnitCode: string;
  conversion: StockConversionSnapshot;
  valueStatus: StockValueStatus;
  valueMicros: bigint | null;
  unitCostMicros: bigint | null;
  currency: string | null;
  costSource: "source_document" | "reversal" | null;
  reversesMovementId: string | null;
};

type Target = { location: LocationRecord; warehouse: InventoryWarehouseRecord };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== "string" || !IDEMPOTENCY_KEY.test(value)) {
    throw new InventoryError(
      "Send an idempotency key of 8 to 200 letters, digits, dots, colons, hyphens or underscores.",
      400,
      "idempotency_key_required",
      "idempotencyKey",
    );
  }
  return value;
}

function parseEffectiveAt(value: unknown): Date | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && /(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  throw new InventoryError(
    "Enter the effective time as an ISO date and time with its offset.",
    400,
    "effective_time_invalid",
    "effectiveAt",
  );
}

function parseOptionalShortText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new InventoryError("Enter this value as text.", 400, "body_invalid", field);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new InventoryError(`This text can be at most ${max} characters.`, 400, "text_too_long", field);
  }
  return trimmed || null;
}

/** The source document a workflow loaded and locked before posting from it. */
export type StockSource = { type: string; publicId: string; reference: string | null; locationPublicId: string };

function parseSource(value: unknown, kind: SourceStockOperationKind): StockSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InventoryError("Name the source document of this operation.", 400, "source_required", "source");
  }
  const body = value as Record<string, unknown>;
  if (typeof body.type !== "string" || !SOURCE_TYPE.test(body.type) || !STOCK_KIND_RULES[kind].sourceTypes.includes(body.type)) {
    throw new InventoryError("This source cannot post this kind of stock operation.", 400, "source_type_invalid", "source.type");
  }
  if (typeof body.publicId !== "string" || !body.publicId.trim() || body.publicId.length > 120) {
    throw new InventoryError("Name the source document of this operation.", 400, "source_required", "source.publicId");
  }
  if (typeof body.locationPublicId !== "string" || !body.locationPublicId) {
    throw new InventoryError("The source document's branch is required.", 400, "source_required", "source.locationPublicId");
  }
  return {
    type: body.type,
    publicId: body.publicId.trim(),
    reference: parseOptionalShortText(body.reference, "source.reference", 200),
    locationPublicId: body.locationPublicId,
  };
}

type RawLine = { itemPublicId: string; unitPublicId: string; quantity: string; unitCost: string | null; field: string };

function parseLines(value: unknown): RawLine[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new InventoryError("Add at least one line.", 400, "lines_required", "lines");
  }
  if (value.length > MAX_STOCK_LINES) {
    throw new InventoryError(`An operation can have at most ${MAX_STOCK_LINES} lines.`, 400, "too_many_lines", "lines");
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const field = `lines.${index}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new InventoryError("Each line must be an object.", 400, "body_invalid", field);
    }
    const line = entry as Record<string, unknown>;
    if (typeof line.itemPublicId !== "string" || !line.itemPublicId) {
      throw new InventoryError("Item not found.", 404, "item_not_found", `${field}.itemPublicId`);
    }
    if (seen.has(line.itemPublicId)) {
      throw new InventoryError("Each item can appear once per operation.", 400, "duplicate_item_line", `${field}.itemPublicId`);
    }
    seen.add(line.itemPublicId);
    if (typeof line.unitPublicId !== "string" || !line.unitPublicId) {
      throw new InventoryError("Unit not found.", 404, "unit_not_found", `${field}.unitPublicId`);
    }
    if (typeof line.quantity !== "string" || !SIGNED_DECIMAL.test(line.quantity.trim())) {
      throw new InventoryError("Enter the quantity as a plain signed decimal number.", 400, "quantity_invalid", `${field}.quantity`);
    }
    let unitCost: string | null = null;
    if (line.unitCost !== undefined && line.unitCost !== null && line.unitCost !== "") {
      if (typeof line.unitCost !== "string") {
        throw new InventoryError("Enter the unit cost as a decimal string.", 400, "unit_cost_invalid", `${field}.unitCost`);
      }
      unitCost = line.unitCost.trim();
    }
    return { itemPublicId: line.itemPublicId, unitPublicId: line.unitPublicId, quantity: line.quantity.trim(), unitCost, field };
  });
}

function parseSignedMicros(text: string, field: string): bigint {
  const negative = text.startsWith("-");
  const parsed = majorToMicrosExact(negative ? text.slice(1) : text);
  if (parsed.status !== "ok") {
    throw new InventoryError("Enter the quantity as a plain signed decimal number.", 400, "quantity_invalid", field);
  }
  if (parsed.value === BigInt(0)) {
    throw new InventoryError("A line cannot have a zero quantity.", 400, "quantity_zero", field);
  }
  return negative ? -parsed.value : parsed.value;
}

function parseUnitCostMicros(text: string | null, field: string): bigint | null {
  if (text === null) return null;
  const parsed = majorToMicrosExact(text);
  if (parsed.status === "ok") return parsed.value;
  if (parsed.status === "invalid" && parsed.reason === "too_precise") {
    throw new InventoryError("A unit cost can have at most 6 decimal places.", 400, "unit_cost_too_precise", field);
  }
  throw new InventoryError("Enter the unit cost as a decimal number of zero or more.", 400, "unit_cost_invalid", field);
}

function hashRequest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function loadActorInTx(
  tx: DbClient,
  tenantId: string,
  membership: ActiveStaffMembership,
  actorSubject: string,
): Promise<PostingActor> {
  if (!UUID.test(membership.membershipId) || !actorSubject.trim()) {
    throw new InventoryError("Your membership is not active in this business.", 403, "membership_inactive");
  }
  // Re-read inside the posting transaction and share-lock it, so a membership
  // deactivated or demoted mid-request cannot post with its old role.
  const [row] = await tx
    .select({ id: staffMemberships.id, role: staffMemberships.role, status: staffMemberships.status })
    .from(staffMemberships)
    .where(and(eq(staffMemberships.tenantId, tenantId), eq(staffMemberships.id, membership.membershipId)))
    .limit(1)
    .for("share");
  if (!row || row.status !== "active") {
    throw new InventoryError("Your membership is not active in this business.", 403, "membership_inactive");
  }
  return { subject: actorSubject.trim(), role: row.role, membershipId: row.id };
}

async function hasBranchAccessInTx(tx: DbClient, tenantId: string, actor: PostingActor, locationId: string) {
  if (actor.role === "administrator") return true;
  const [scope] = await tx
    .select({ id: staffLocationScopes.id })
    .from(staffLocationScopes)
    .where(
      and(
        eq(staffLocationScopes.tenantId, tenantId),
        eq(staffLocationScopes.staffMembershipId, actor.membershipId),
        eq(staffLocationScopes.locationId, locationId),
      ),
    )
    .limit(1);
  return Boolean(scope);
}

/**
 * One permitted, active branch and an active warehouse of that branch, both
 * loaded and share-locked here. All Branches and blanks are refused before
 * any lookup; the QOS-192/196 guards then run on the server-built list.
 */
async function resolveTargetInTx(
  tx: DbClient,
  tenantId: string,
  actor: PostingActor,
  currency: string,
  locationPublicId: unknown,
  warehousePublicId: unknown,
): Promise<Target> {
  if (typeof locationPublicId !== "string" || !locationPublicId.trim() || locationPublicId === ALL_BRANCHES) {
    throw new InventoryError(
      "All branches is a read view. Choose one branch for this operation.",
      400,
      "branch_required",
      "locationPublicId",
    );
  }
  const [location] = await tx
    .select()
    .from(locations)
    .where(and(eq(locations.tenantId, tenantId), eq(locations.publicId, locationPublicId)))
    .limit(1)
    .for("share");
  if (!location) {
    throw new InventoryError("Branch not found.", 404, "location_not_found", "locationPublicId");
  }
  if (!(await hasBranchAccessInTx(tx, tenantId, actor, location.id))) {
    throw new InventoryError("Your membership does not include this branch.", 403, "branch_not_permitted", "locationPublicId");
  }
  if (location.status !== "active") {
    throw new InventoryError("This branch is suspended and cannot post stock.", 400, "location_suspended", "locationPublicId");
  }
  const branch: PermittedBranch = {
    publicId: location.publicId,
    name: location.name,
    status: location.status,
    timezone: location.timezone,
    currency,
  };
  assertOperationalBranch(location.publicId, [branch]);

  if (typeof warehousePublicId !== "string" || !warehousePublicId) {
    throw new InventoryError("Warehouse not found.", 404, "warehouse_not_found", "warehousePublicId");
  }
  // Share lock: warehouse archive takes an update lock, so it waits for this posting.
  const [warehouse] = await tx
    .select()
    .from(inventoryWarehouses)
    .where(and(eq(inventoryWarehouses.tenantId, tenantId), eq(inventoryWarehouses.publicId, warehousePublicId)))
    .limit(1)
    .for("share");
  if (!warehouse) {
    throw new InventoryError("Warehouse not found.", 404, "warehouse_not_found", "warehousePublicId");
  }
  if (warehouse.locationId !== location.id) {
    throw new InventoryError("This warehouse belongs to another branch.", 409, "warehouse_other_branch", "warehousePublicId");
  }
  if (warehouse.status !== "active") {
    throw new InventoryError("This warehouse is archived. Restore it before posting stock.", 409, "warehouse_archived", "warehousePublicId");
  }
  assertWarehouseBelongsToBranch({ locationPublicId: location.publicId, status: warehouse.status }, branch);
  return { location, warehouse };
}

async function tenantCurrencyInTx(tx: DbClient, tenantId: string) {
  const [tenant] = await tx.select({ baseCurrency: tenants.baseCurrency }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) {
    throw new InventoryError("Business not found.", 404, "tenant_not_found");
  }
  return tenant.baseCurrency.trim();
}

async function loadPostableItemInTx(tx: DbClient, tenantId: string, publicId: string, field: string) {
  // Share lock: an item update (archive, storage unit change) takes an update lock.
  const [item] = await tx
    .select()
    .from(inventoryItems)
    .where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.publicId, publicId)))
    .limit(1)
    .for("share");
  if (!item) {
    throw new InventoryError("Item not found.", 404, "item_not_found", field);
  }
  if (item.status !== "active") {
    throw new InventoryError("This item is archived. Restore it before posting stock.", 400, "item_archived", field);
  }
  if (!item.storageUnitId) {
    throw new InventoryError("Set the item's storage unit before posting stock.", 409, "storage_unit_required", field);
  }
  return item as InventoryItemRecord & { storageUnitId: string };
}

function graphUnit(unit: InventoryUnitRecord): GraphUnit {
  return { id: unit.id, code: unit.code, quantityKind: unit.quantityKind, standardCode: unit.standardCode, status: unit.status };
}

/** Converts an entered quantity to exact storage-unit micros with the item's rules live on `rulesOn`. */
async function convertToStorageInTx(
  tx: DbClient,
  tenantId: string,
  item: InventoryItemRecord & { storageUnitId: string },
  enteredUnit: InventoryUnitRecord,
  enteredQuantityMicros: bigint,
  units: InventoryUnitRecord[],
  rulesOn: string,
  field: string,
): Promise<{ quantityMicros: bigint; conversion: StockConversionSnapshot }> {
  const rules = await tx
    .select()
    .from(inventoryItemConversions)
    .where(
      and(
        eq(inventoryItemConversions.tenantId, tenantId),
        eq(inventoryItemConversions.itemId, item.id),
        lte(inventoryItemConversions.effectiveFrom, rulesOn),
        or(isNull(inventoryItemConversions.effectiveTo), gt(inventoryItemConversions.effectiveTo, rulesOn)),
      ),
    )
    .orderBy(asc(inventoryItemConversions.createdAt));
  const graph = buildItemGraph(
    units.map(graphUnit),
    rules.map((rule) => ({ id: rule.id, fromUnitId: rule.fromUnitId, toUnitId: rule.toUnitId, factorMicros: rule.factorMicros })),
  );
  const path = findPath(graph, enteredUnit.id, item.storageUnitId);
  if (!path) {
    throw new InventoryError(
      "This unit does not convert to the item's storage unit. Add a conversion for the item first.",
      409,
      "unit_not_convertible",
      `${field}.unitPublicId`,
    );
  }
  const numerator = enteredQuantityMicros * path.factor.numerator;
  if (numerator % path.factor.denominator !== BigInt(0)) {
    throw new InventoryError(
      "This quantity does not convert to the storage unit exactly within 6 decimal places. A rounding rule has not been decided yet.",
      409,
      "quantity_conversion_inexact",
      `${field}.quantity`,
    );
  }
  const rulePublicIds = new Map(rules.map((rule) => [rule.id, rule.publicId]));
  return {
    quantityMicros: numerator / path.factor.denominator,
    conversion: {
      factor: toExactDecimalString(path.factor, 12) ?? `${path.factor.numerator}/${path.factor.denominator}`,
      path: path.hops.length === 0 ? [enteredUnit.code] : [enteredUnit.code, ...path.hops.map((hop) => hop.toCode)],
      rulePublicIds: path.hops.flatMap((hop) => (hop.ruleId ? [rulePublicIds.get(hop.ruleId)!] : [])),
      rulesOn,
    },
  };
}

async function prepareLinesInTx(
  tx: DbClient,
  tenantId: string,
  kind: SourceStockOperationKind,
  lines: RawLine[],
  rulesOn: string,
  currency: string,
): Promise<PreparedLine[]> {
  const units = await loadTenantUnitsInTx(tx, tenantId);
  const prepared: PreparedLine[] = [];
  for (const line of lines) {
    const item = await loadPostableItemInTx(tx, tenantId, line.itemPublicId, `${line.field}.itemPublicId`);
    const unit = await loadUnitByPublicIdInTx(tx, tenantId, line.unitPublicId, `${line.field}.unitPublicId`, "share");
    if (unit.status !== "active") {
      throw new InventoryError("Archived units cannot be used here. Restore the unit first.", 400, "unit_archived", `${line.field}.unitPublicId`);
    }
    const quantityField = `${line.field}.quantity`;
    assertQuantityPrecision(unit, line.quantity.replace(/^-/, ""), quantityField);
    const enteredQuantityMicros = parseSignedMicros(line.quantity, quantityField);
    assertDirection(kind, enteredQuantityMicros, quantityField);
    const unitCostMicros = parseUnitCostMicros(line.unitCost, `${line.field}.unitCost`);
    const { quantityMicros, conversion } = await convertToStorageInTx(
      tx,
      tenantId,
      item,
      unit,
      enteredQuantityMicros,
      units,
      rulesOn,
      line.field,
    );
    const valuation = valueLine(enteredQuantityMicros, unitCostMicros, `${line.field}.unitCost`);
    prepared.push({
      item,
      storageUnitId: item.storageUnitId,
      quantityMicros,
      enteredQuantityMicros,
      enteredUnitId: unit.id,
      enteredUnitCode: unit.code,
      conversion,
      valueStatus: valuation.valueStatus,
      valueMicros: valuation.valueMicros,
      unitCostMicros: valuation.unitCostMicros,
      currency: valuation.valueStatus === "known" ? currency : null,
      costSource: valuation.costSource,
      reversesMovementId: null,
    });
  }
  return prepared;
}

async function findOperationInTx(tx: DbClient, tenantId: string, column: "key" | "source", a: string, b?: string) {
  const [row] = await tx
    .select()
    .from(stockOperations)
    .where(
      column === "key"
        ? and(eq(stockOperations.tenantId, tenantId), eq(stockOperations.idempotencyKey, a))
        : and(eq(stockOperations.tenantId, tenantId), eq(stockOperations.sourceType, a), eq(stockOperations.sourcePublicId, b!)),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Returns the original result for a retried key, after checking that the
 * caller may still see that branch; a different request under the same key
 * is refused rather than silently answered with someone else's operation.
 */
async function replayInTx(
  tx: DbClient,
  tenantId: string,
  actor: PostingActor,
  existing: StockOperationRecord,
  requestHash: string,
): Promise<StockPostingResult> {
  if (existing.requestHash !== requestHash) {
    throw new InventoryConflictError(
      "This idempotency key was already used for a different stock operation.",
      "idempotency_key_reused",
      "idempotencyKey",
    );
  }
  if (!(await hasBranchAccessInTx(tx, tenantId, actor, existing.locationId))) {
    throw new InventoryError("Your membership does not include this branch.", 403, "branch_not_permitted", "locationPublicId");
  }
  return { operation: await loadOperationViewInTx(tx, tenantId, existing.id), replayed: true };
}

async function lockPositionsInTx(tx: DbClient, tenantId: string, warehouseId: string, itemIds: string[]) {
  // Sorted, so two operations touching the same positions always lock in the same order.
  for (const itemId of [...new Set(itemIds)].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stock:${tenantId}:${warehouseId}:${itemId}`}, 0))`);
  }
}

async function assertNotNegativeInTx(
  tx: DbClient,
  tenantId: string,
  warehouseId: string,
  line: PreparedLine,
  effectiveAt: Date,
  field: string,
) {
  if (line.quantityMicros >= BigInt(0)) return;
  const at = effectiveAt.toISOString();
  const rows = (await tx.execute(sql`
    WITH position AS (
      SELECT effective_at, sum(quantity_micros) OVER (ORDER BY effective_at, ledger_sequence) AS running
      FROM qos.stock_movements
      WHERE tenant_id = ${tenantId} AND warehouse_id = ${warehouseId} AND item_id = ${line.item.id}
    )
    SELECT
      (SELECT coalesce(sum(quantity_micros), 0) FROM qos.stock_movements
        WHERE tenant_id = ${tenantId} AND warehouse_id = ${warehouseId} AND item_id = ${line.item.id}
          AND effective_at <= ${at}::timestamptz)::text AS balance_at,
      (SELECT min(running) FROM position WHERE effective_at > ${at}::timestamptz)::text AS min_later
  `)) as unknown as Array<{ balance_at: string; min_later: string | null }>;
  const balanceAtEffective = BigInt(rows[0]!.balance_at);
  const minLaterRunning = rows[0]!.min_later === null ? null : BigInt(rows[0]!.min_later);
  if (wouldGoNegative({ balanceAtEffective, minLaterRunning, delta: line.quantityMicros })) {
    throw new InventoryDetailError(
      "This would take stock below zero. Negative stock needs a policy that has not been decided yet.",
      "negative_stock_policy_unresolved",
      field,
      {
        itemPublicId: line.item.publicId,
        balanceAtEffective: microsToDecimalString(balanceAtEffective),
        lowestLaterBalance: minLaterRunning === null ? null : microsToDecimalString(minLaterRunning),
        change: microsToDecimalString(line.quantityMicros),
      },
    );
  }
}

type WriteInput = {
  tenantId: string;
  actor: PostingActor;
  kind: StockOperationKind;
  target: Target;
  idempotencyKey: string;
  requestHash: string;
  source: { type: string; publicId: string; reference: string | null };
  reversesOperationId: string | null;
  reason: string | null;
  effectiveAt: Date;
  recordedAt: Date;
  lines: PreparedLine[];
};

async function writeOperationInTx(tx: DbClient, input: WriteInput): Promise<StockPostingResult> {
  const { tenantId, actor, target, lines } = input;
  // Inserting the operation first claims the idempotency key and the source:
  // a concurrent duplicate blocks on the unique index until this commits.
  const [operation] = await tx
    .insert(stockOperations)
    .values({
      tenantId,
      publicId: `stkop_${shortRandomHex(20)}`,
      kind: input.kind,
      locationId: target.location.id,
      warehouseId: target.warehouse.id,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      sourceType: input.source.type,
      sourcePublicId: input.source.publicId,
      sourceReference: input.source.reference,
      reversesOperationId: input.reversesOperationId,
      reason: input.reason,
      effectiveAt: input.effectiveAt,
      recordedAt: input.recordedAt,
      actorSubject: actor.subject,
      actorRole: actor.role,
      lineCount: lines.length,
      policy: STOCK_POLICY,
    })
    .returning();
  await lockPositionsInTx(
    tx,
    tenantId,
    target.warehouse.id,
    lines.map((line) => line.item.id),
  );
  for (const [index, line] of lines.entries()) {
    await assertNotNegativeInTx(tx, tenantId, target.warehouse.id, line, input.effectiveAt, `lines.${index}.quantity`);
  }
  await tx.insert(stockMovements).values(
    lines.map((line, index) => ({
      tenantId,
      publicId: `stkmv_${shortRandomHex(20)}`,
      operationId: operation!.id,
      lineNumber: index + 1,
      locationId: target.location.id,
      warehouseId: target.warehouse.id,
      warehouseCode: target.warehouse.code,
      itemId: line.item.id,
      quantityMicros: line.quantityMicros,
      storageUnitId: line.storageUnitId,
      enteredQuantityMicros: line.enteredQuantityMicros,
      enteredUnitId: line.enteredUnitId,
      conversion: line.conversion,
      valueStatus: line.valueStatus,
      valueMicros: line.valueMicros,
      unitCostMicros: line.unitCostMicros,
      currency: line.currency,
      costSource: line.costSource,
      reversesMovementId: line.reversesMovementId,
      effectiveAt: input.effectiveAt,
      recordedAt: input.recordedAt,
      actorSubject: actor.subject,
    })),
  );
  await recordTenantAuditEventInTx(tx, {
    tenantId,
    locationId: target.location.id,
    actorSubject: actor.subject,
    actorClass: actor.role === "administrator" ? "staff_administrator" : "staff_user",
    action: input.kind === "reversal" ? "inventory.stock_operation.reverse" : "inventory.stock_operation.post",
    entityType: "stock_operation",
    entityPublicId: operation!.publicId,
    entityVersion: 1,
    changeSummary: {
      after: {
        kind: input.kind,
        warehouse: target.warehouse.code,
        source: `${input.source.type}:${input.source.publicId}`,
        effectiveAt: input.effectiveAt.toISOString(),
        policy: STOCK_POLICY.version,
        lines: lines.map((line) => ({
          item: line.item.publicId,
          quantity: microsToDecimalString(line.enteredQuantityMicros),
          unit: line.enteredUnitCode,
          value: line.valueStatus,
        })),
      },
    },
  });
  return { operation: await loadOperationViewInTx(tx, tenantId, operation!.id), replayed: false };
}

/**
 * Posts one source operation inside the caller's tenant transaction (the
 * caller writes and locks its source document in the same transaction).
 * A unique violation on the key aborts the transaction: the caller retries
 * and gets the replay, as `postStockOperation` does.
 */
export async function postStockOperationInTx(
  tx: DbClient,
  tenantId: string,
  membership: ActiveStaffMembership,
  actorSubject: string,
  input: unknown,
): Promise<StockPostingResult> {
  const body = asBody(input);
  const idempotencyKey = parseIdempotencyKey(body.idempotencyKey);
  if (body.kind === "reversal") {
    throw new InventoryError("Reverse an operation through its reversal action.", 400, "kind_invalid", "kind");
  }
  if (!isStockOperationKind(body.kind)) {
    throw new InventoryError("Choose a stock operation type from the list.", 400, "kind_invalid", "kind");
  }
  const kind = body.kind as SourceStockOperationKind;
  const source = parseSource(body.source, kind);
  const lines = parseLines(body.lines);
  const requestedEffectiveAt = parseEffectiveAt(body.effectiveAt);
  const requestHash = hashRequest({
    kind,
    locationPublicId: body.locationPublicId ?? null,
    warehousePublicId: body.warehousePublicId ?? null,
    effectiveAt: requestedEffectiveAt?.toISOString() ?? null,
    source,
    lines: lines.map((line) => [line.itemPublicId, line.unitPublicId, line.quantity, line.unitCost]),
  });

  const actor = await loadActorInTx(tx, tenantId, membership, actorSubject);
  assertKindPermitted(kind, actor.role);
  const existing = await findOperationInTx(tx, tenantId, "key", idempotencyKey);
  if (existing) {
    return replayInTx(tx, tenantId, actor, existing, requestHash);
  }
  const currency = await tenantCurrencyInTx(tx, tenantId);
  const target = await resolveTargetInTx(tx, tenantId, actor, currency, body.locationPublicId, body.warehousePublicId);
  if (source.locationPublicId !== target.location.publicId) {
    throw new InventoryError("The source document belongs to another branch.", 409, "source_branch_mismatch", "source.locationPublicId");
  }
  const posted = await findOperationInTx(tx, tenantId, "source", source.type, source.publicId);
  if (posted) {
    throw new InventoryDetailError("This source document has already been posted.", "source_already_posted", "source.publicId", {
      operationPublicId: posted.publicId,
    });
  }
  const recordedAt = await databaseNow(tx);
  const effectiveAt = requestedEffectiveAt ?? recordedAt;
  assertEffectiveTimeAccepted(effectiveAt, recordedAt, target.location.timezone);
  const rulesOn = calendarDateInTimeZone(effectiveAt, target.location.timezone);
  const prepared = await prepareLinesInTx(tx, tenantId, kind, lines, rulesOn, currency);
  return writeOperationInTx(tx, {
    tenantId,
    actor,
    kind,
    target,
    idempotencyKey,
    requestHash,
    source: { type: source.type, publicId: source.publicId, reference: source.reference },
    reversesOperationId: null,
    reason: null,
    effectiveAt,
    recordedAt,
    lines: prepared,
  });
}

/** Maps a lost race on a unique ledger index to its answer: a replay, or a typed 409. */
async function recoverFromUniqueViolation(
  db: DbClient,
  tenantId: string,
  error: unknown,
  post: (tx: DbClient) => Promise<StockPostingResult>,
): Promise<StockPostingResult> {
  const constraint = uniqueViolationConstraint(error);
  if (constraint === "stock_operations_tenant_idempotency_unique") {
    // The other request committed first; run again and the key lookup replays it.
    return withTenantContext(db, tenantId, (tx) => post(tx));
  }
  if (constraint === "stock_operations_source_unique") {
    throw new InventoryConflictError("This source document has already been posted.", "source_already_posted", "source.publicId");
  }
  if (constraint === "stock_operations_one_reversal_unique" || constraint === "stock_movements_one_reversal_unique") {
    throw new InventoryConflictError("This operation has already been reversed.", "operation_already_reversed", "operationPublicId");
  }
  throw error;
}

/** Posts one source operation in its own tenant transaction, replaying a committed duplicate. */
export async function postStockOperation(
  db: DbClient,
  tenantId: string,
  membership: ActiveStaffMembership,
  actorSubject: string,
  input: unknown,
): Promise<StockPostingResult> {
  const post = (tx: DbClient) => postStockOperationInTx(tx, tenantId, membership, actorSubject, input);
  try {
    return await withTenantContext(db, tenantId, (tx) => post(tx));
  } catch (error) {
    return recoverFromUniqueViolation(db, tenantId, error, post);
  }
}

export async function reverseStockOperationInTx(
  tx: DbClient,
  tenantId: string,
  membership: ActiveStaffMembership,
  actorSubject: string,
  operationPublicId: string,
  input: unknown,
): Promise<StockPostingResult> {
  const body = asBody(input);
  const idempotencyKey = parseIdempotencyKey(body.idempotencyKey);
  const reason = parseOptionalShortText(body.reason, "reason", 400);
  if (!reason) {
    throw new InventoryError("Say why this operation is being reversed.", 400, "reason_required", "reason");
  }
  const requestHash = hashRequest({ kind: "reversal", operationPublicId, reason });
  const actor = await loadActorInTx(tx, tenantId, membership, actorSubject);
  assertKindPermitted("reversal", actor.role);
  const existing = await findOperationInTx(tx, tenantId, "key", idempotencyKey);
  if (existing) {
    return replayInTx(tx, tenantId, actor, existing, requestHash);
  }
  const [original] = await tx
    .select({ operation: stockOperations, location: locations, warehouse: inventoryWarehouses })
    .from(stockOperations)
    .innerJoin(locations, and(eq(locations.tenantId, stockOperations.tenantId), eq(locations.id, stockOperations.locationId)))
    .innerJoin(
      inventoryWarehouses,
      and(eq(inventoryWarehouses.tenantId, stockOperations.tenantId), eq(inventoryWarehouses.id, stockOperations.warehouseId)),
    )
    .where(and(eq(stockOperations.tenantId, tenantId), eq(stockOperations.publicId, operationPublicId)))
    .limit(1);
  // No row lock: qos_app cannot lock ledger rows (no UPDATE grant). Ledger rows
  // never change, and the one-reversal unique indexes settle a concurrent reversal.
  if (!original) {
    throw new InventoryError("Stock operation not found.", 404, "operation_not_found", "operationPublicId");
  }
  if (original.operation.kind === "reversal") {
    throw new InventoryError("A reversal cannot itself be reversed. Post a new operation instead.", 409, "reversal_not_reversible", "operationPublicId");
  }
  const currency = await tenantCurrencyInTx(tx, tenantId);
  const target = await resolveTargetInTx(tx, tenantId, actor, currency, original.location.publicId, original.warehouse.publicId);
  const [already] = await tx
    .select({ publicId: stockOperations.publicId })
    .from(stockOperations)
    .where(and(eq(stockOperations.tenantId, tenantId), eq(stockOperations.reversesOperationId, original.operation.id)))
    .limit(1);
  if (already) {
    throw new InventoryDetailError("This operation has already been reversed.", "operation_already_reversed", "operationPublicId", {
      operationPublicId: already.publicId,
    });
  }
  const movements = await tx
    .select()
    .from(stockMovements)
    .where(and(eq(stockMovements.tenantId, tenantId), eq(stockMovements.operationId, original.operation.id)))
    .orderBy(asc(stockMovements.lineNumber));
  const units = await loadTenantUnitsInTx(tx, tenantId);
  const unitCode = new Map(units.map((unit) => [unit.id, unit.code]));
  const lines: PreparedLine[] = [];
  for (const movement of movements) {
    const [item] = await tx
      .select()
      .from(inventoryItems)
      .where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.id, movement.itemId)))
      .limit(1)
      .for("share");
    if (!item || item.status !== "active") {
      throw new InventoryError("An item on this operation is archived. Restore it before reversing.", 400, "item_archived", "operationPublicId");
    }
    // The exact opposite of the posted line: same units, frozen conversion and cost, so nothing is re-derived.
    lines.push({
      item,
      storageUnitId: movement.storageUnitId,
      quantityMicros: -movement.quantityMicros,
      enteredQuantityMicros: -movement.enteredQuantityMicros,
      enteredUnitId: movement.enteredUnitId,
      enteredUnitCode: unitCode.get(movement.enteredUnitId) ?? movement.enteredUnitId,
      conversion: movement.conversion,
      valueStatus: movement.valueStatus,
      valueMicros: movement.valueMicros === null ? null : -movement.valueMicros,
      unitCostMicros: movement.unitCostMicros,
      currency: movement.currency,
      costSource: movement.valueStatus === "known" ? "reversal" : null,
      reversesMovementId: movement.id,
    });
  }
  const recordedAt = await databaseNow(tx);
  return writeOperationInTx(tx, {
    tenantId,
    actor,
    kind: "reversal",
    target,
    idempotencyKey,
    requestHash,
    source: { type: "stock_operation", publicId: original.operation.publicId, reference: null },
    reversesOperationId: original.operation.id,
    reason,
    effectiveAt: recordedAt,
    recordedAt,
    lines,
  });
}

/** Reverses a posted operation with linked opposite movements, effective now. */
export async function reverseStockOperation(
  db: DbClient,
  tenantId: string,
  membership: ActiveStaffMembership,
  actorSubject: string,
  operationPublicId: string,
  input: unknown,
): Promise<StockPostingResult> {
  const post = (tx: DbClient) => reverseStockOperationInTx(tx, tenantId, membership, actorSubject, operationPublicId, input);
  try {
    return await withTenantContext(db, tenantId, (tx) => post(tx));
  } catch (error) {
    return recoverFromUniqueViolation(db, tenantId, error, post);
  }
}
