import { and, asc, desc, eq, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { DbClient } from "@/db/client";
import {
  type InventoryItemRecord,
  inventoryItems,
  type InventoryUnitRecord,
  inventoryUnits,
  type InventoryWarehouseRecord,
  inventoryWarehouses,
  type LocationRecord,
  locations,
  type StockConversionSnapshot,
  type StockMovementRecord,
  stockMovements,
  type StockOperationKind,
  type StockOperationRecord,
  stockOperations,
  type StockPolicySnapshot,
  type StockValueStatus,
} from "@/db/schema";
import { InventoryError } from "@/lib/inventory/errors";
import { fromMicros, microsToDecimalString, toDecimalString } from "@/lib/inventory/quantity-math";
import {
  isStockOperationKind,
  type PositionValuation,
  STOCK_SOURCE_FEEDS,
  type SourceStockOperationKind,
  valuePosition,
} from "@/lib/inventory/stock-policy";
import type { ActiveStaffMembership } from "@/lib/staff/auth";
import { ALL_BRANCHES, assertReadableBranch, loadBranchContext } from "@/lib/staff/branch-context";
import { withTenantContext } from "@/lib/tenant/context";

/* QOS-201 stock ledger reads: balances per warehouse and item at an as-of
   cutoff, the searchable movement ledger and one operation with its lines.
   Everything is computed from the append-only movements on the server; the
   browser only chooses filters. A value that depends on a missing cost or on
   the undecided valuation method is reported as such, never as zero.

   Scope: All Branches is a read view (administrators, or users with more
   than one branch); users read only the branches in their location scope. */

export type StockRef = { publicId: string; nameEn: string; nameAr: string | null };

export type StockMovementView = {
  publicId: string;
  operationPublicId: string;
  operationKind: StockOperationKind;
  lineNumber: number;
  item: StockRef & { status: "active" | "archived" };
  warehouse: StockRef & { code: string };
  branch: { publicId: string; name: string };
  /** Exact signed quantity in the storage unit. */
  quantity: string;
  storageUnit: { publicId: string; code: string; decimalPlaces: number };
  /** Exact signed quantity as entered. */
  enteredQuantity: string;
  enteredUnit: { publicId: string; code: string };
  conversion: StockConversionSnapshot;
  valueStatus: StockValueStatus;
  /** Exact signed value in `currency`; null unless valueStatus is known. */
  value: string | null;
  unitCost: string | null;
  currency: string | null;
  costSource: "source_document" | "reversal" | null;
  effectiveAt: string;
  recordedAt: string;
  actorSubject: string;
  source: { type: string; publicId: string; reference: string | null };
  reversesMovementPublicId: string | null;
};

export type StockOperationView = {
  publicId: string;
  kind: StockOperationKind;
  branch: { publicId: string; name: string; timezone: string };
  warehouse: StockRef & { code: string };
  source: { type: string; publicId: string; reference: string | null };
  reason: string | null;
  effectiveAt: string;
  recordedAt: string;
  actorSubject: string;
  actorRole: "administrator" | "user";
  reversesOperationPublicId: string | null;
  policy: StockPolicySnapshot;
  movements: StockMovementView[];
};

export type StockOperationDetailView = StockOperationView & {
  /** The reversal posted against this operation, if any (live: can appear after posting). */
  reversedByOperationPublicId: string | null;
};

export type ValuationView =
  | { status: "known"; value: string; currency: string }
  | { status: "missing_cost"; missingCostCount: number }
  | { status: "policy_pending"; policyPendingCount: number; missingCostCount: number };

export type StockBalanceView = {
  item: StockRef & { status: "active" | "archived" };
  warehouse: StockRef & { code: string; status: "active" | "archived" };
  branch: { publicId: string; name: string };
  storageUnit: { publicId: string; code: string; decimalPlaces: number };
  /** Exact quantity at the cutoff. */
  quantity: string;
  /** Rounded half-up to the storage unit's decimal places, for display. */
  quantityDisplay: string;
  valuation: ValuationView;
  movementCount: number;
  lastEffectiveAt: string;
  /** Movements effective before the cutoff that were recorded after it. */
  recordedAfterCutoffCount: number;
};

export type StockCoverageView = {
  asOf: string;
  /** When this answer was computed: no movement recorded later is included. */
  computedAt: string;
  feeds: Array<{ kind: SourceStockOperationKind; connected: boolean; movementCount: number; lastEffectiveAt: string | null }>;
  reversalCount: number;
  recordedAfterCutoffCount: number;
  warehouses: { inScope: number; withMovements: number };
};

export type StockBalancesView = {
  branch: string;
  asOf: string;
  currency: string;
  balances: StockBalanceView[];
  coverage: StockCoverageView;
};

export type StockMovementsPage = {
  branch: string;
  asOf: string;
  movements: Array<StockMovementView & { positionAfter: string }>;
  nextCursor: string | null;
};

const MAX_PAGE_SIZE = 200;
const DEFAULT_PAGE_SIZE = 50;

function iso(value: Date) {
  return value.toISOString();
}

function valuationView(valuation: PositionValuation, currency: string): ValuationView {
  if (valuation.status === "known") {
    return { status: "known", value: microsToDecimalString(valuation.valueMicros), currency };
  }
  return valuation;
}

export function parseAsOf(value: unknown, now: Date): Date {
  if (value === undefined || value === null || value === "") {
    return now;
  }
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    throw new InventoryError("Enter the as-of time as an ISO date and time.", 400, "as_of_invalid", "asOf");
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new InventoryError("Enter the as-of time as an ISO date and time.", 400, "as_of_invalid", "asOf");
  }
  return parsed;
}

function optionalText(value: unknown, field: string, max = 120): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new InventoryError("Enter this filter as text.", 400, "filter_invalid", field);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new InventoryError("This filter is too long.", 400, "filter_invalid", field);
  }
  return trimmed || null;
}

function likePattern(text: string) {
  return `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/** Resolves the read scope: the requested (or default) branch, checked against the server's permitted list. */
async function readScope(db: DbClient, tenantId: string, membership: ActiveStaffMembership, requested: unknown) {
  const context = await loadBranchContext(db, tenantId, membership);
  const wanted = optionalText(requested, "branch") ?? context.defaultSelection;
  if (!wanted) {
    return { selection: null, locationPublicIds: [] as string[], currency: context.baseCurrency };
  }
  const selection = assertReadableBranch(wanted, context);
  const locationPublicIds =
    selection === ALL_BRANCHES ? context.branches.map((branch) => branch.publicId) : [selection];
  return { selection, locationPublicIds, currency: context.baseCurrency };
}

type MovementRow = {
  movement: StockMovementRecord;
  operation: StockOperationRecord;
  item: InventoryItemRecord;
  warehouse: InventoryWarehouseRecord;
  location: LocationRecord;
  storageUnit: InventoryUnitRecord;
  reversesPublicId: string | null;
};

const enteredUnits = alias(inventoryUnits, "entered_units");
const reversedMovements = alias(stockMovements, "reversed_movements");

function movementView(row: MovementRow, enteredUnit: { publicId: string; code: string }): StockMovementView {
  const { movement, operation, item, warehouse, location, storageUnit } = row;
  return {
    publicId: movement.publicId,
    operationPublicId: operation.publicId,
    operationKind: operation.kind,
    lineNumber: movement.lineNumber,
    item: { publicId: item.publicId, nameEn: item.nameEn, nameAr: item.nameAr, status: item.status },
    warehouse: { publicId: warehouse.publicId, nameEn: warehouse.nameEn, nameAr: warehouse.nameAr, code: movement.warehouseCode },
    branch: { publicId: location.publicId, name: location.name },
    quantity: microsToDecimalString(movement.quantityMicros),
    storageUnit: { publicId: storageUnit.publicId, code: storageUnit.code, decimalPlaces: storageUnit.decimalPlaces },
    enteredQuantity: microsToDecimalString(movement.enteredQuantityMicros),
    enteredUnit,
    conversion: movement.conversion,
    valueStatus: movement.valueStatus,
    value: movement.valueMicros === null ? null : microsToDecimalString(movement.valueMicros),
    unitCost: movement.unitCostMicros === null ? null : microsToDecimalString(movement.unitCostMicros),
    currency: movement.currency,
    costSource: movement.costSource,
    effectiveAt: iso(movement.effectiveAt),
    recordedAt: iso(movement.recordedAt),
    actorSubject: movement.actorSubject,
    source: { type: operation.sourceType, publicId: operation.sourcePublicId, reference: operation.sourceReference },
    reversesMovementPublicId: row.reversesPublicId,
  };
}

/** Callers add the where clause, which must include the tenant. */
function movementQuery(tx: DbClient) {
  return tx
    .select({
      movement: stockMovements,
      operation: stockOperations,
      item: inventoryItems,
      warehouse: inventoryWarehouses,
      location: locations,
      storageUnit: inventoryUnits,
      enteredUnitPublicId: enteredUnits.publicId,
      enteredUnitCode: enteredUnits.code,
      reversesPublicId: reversedMovements.publicId,
      positionAfter: sql<string>`(
        SELECT sum(position.quantity_micros) FROM qos.stock_movements position
        WHERE position.tenant_id = ${stockMovements.tenantId}
          AND position.warehouse_id = ${stockMovements.warehouseId}
          AND position.item_id = ${stockMovements.itemId}
          AND (position.effective_at, position.ledger_sequence) <= (${stockMovements.effectiveAt}, ${stockMovements.ledgerSequence})
      )::text`,
    })
    .from(stockMovements)
    .innerJoin(
      stockOperations,
      and(eq(stockOperations.tenantId, stockMovements.tenantId), eq(stockOperations.id, stockMovements.operationId)),
    )
    .innerJoin(inventoryItems, and(eq(inventoryItems.tenantId, stockMovements.tenantId), eq(inventoryItems.id, stockMovements.itemId)))
    .innerJoin(
      inventoryWarehouses,
      and(eq(inventoryWarehouses.tenantId, stockMovements.tenantId), eq(inventoryWarehouses.id, stockMovements.warehouseId)),
    )
    .innerJoin(locations, and(eq(locations.tenantId, stockMovements.tenantId), eq(locations.id, stockMovements.locationId)))
    .innerJoin(
      inventoryUnits,
      and(eq(inventoryUnits.tenantId, stockMovements.tenantId), eq(inventoryUnits.id, stockMovements.storageUnitId)),
    )
    .innerJoin(
      enteredUnits,
      and(eq(enteredUnits.tenantId, stockMovements.tenantId), eq(enteredUnits.id, stockMovements.enteredUnitId)),
    )
    .leftJoin(
      reversedMovements,
      and(eq(reversedMovements.tenantId, stockMovements.tenantId), eq(reversedMovements.id, stockMovements.reversesMovementId)),
    )
    .$dynamic();
}

type MovementQueryRow = Awaited<ReturnType<ReturnType<typeof movementQuery>["execute"]>>[number];

function toMovementView(row: MovementQueryRow): StockMovementView {
  return movementView(
    {
      movement: row.movement,
      operation: row.operation,
      item: row.item,
      warehouse: row.warehouse,
      location: row.location,
      storageUnit: row.storageUnit,
      reversesPublicId: row.reversesPublicId,
    },
    { publicId: row.enteredUnitPublicId, code: row.enteredUnitCode },
  );
}

/** The posted operation with its lines, as returned by posting and on replay. */
export async function loadOperationViewInTx(tx: DbClient, tenantId: string, operationId: string): Promise<StockOperationView> {
  const [row] = await tx
    .select({ operation: stockOperations, warehouse: inventoryWarehouses, location: locations })
    .from(stockOperations)
    .innerJoin(
      inventoryWarehouses,
      and(eq(inventoryWarehouses.tenantId, stockOperations.tenantId), eq(inventoryWarehouses.id, stockOperations.warehouseId)),
    )
    .innerJoin(locations, and(eq(locations.tenantId, stockOperations.tenantId), eq(locations.id, stockOperations.locationId)))
    .where(and(eq(stockOperations.tenantId, tenantId), eq(stockOperations.id, operationId)))
    .limit(1);
  if (!row) {
    throw new InventoryError("Stock operation not found.", 404, "operation_not_found", "operationPublicId");
  }
  const reverses = row.operation.reversesOperationId
    ? (
        await tx
          .select({ publicId: stockOperations.publicId })
          .from(stockOperations)
          .where(and(eq(stockOperations.tenantId, tenantId), eq(stockOperations.id, row.operation.reversesOperationId)))
          .limit(1)
      )[0]?.publicId ?? null
    : null;
  const movements = await movementQuery(tx)
    .where(and(eq(stockMovements.tenantId, tenantId), eq(stockMovements.operationId, operationId)))
    .orderBy(asc(stockMovements.lineNumber));
  const { operation, warehouse, location } = row;
  return {
    publicId: operation.publicId,
    kind: operation.kind,
    branch: { publicId: location.publicId, name: location.name, timezone: location.timezone },
    warehouse: { publicId: warehouse.publicId, nameEn: warehouse.nameEn, nameAr: warehouse.nameAr, code: warehouse.code },
    source: { type: operation.sourceType, publicId: operation.sourcePublicId, reference: operation.sourceReference },
    reason: operation.reason,
    effectiveAt: iso(operation.effectiveAt),
    recordedAt: iso(operation.recordedAt),
    actorSubject: operation.actorSubject,
    actorRole: operation.actorRole,
    reversesOperationPublicId: reverses,
    policy: operation.policy,
    movements: movements.map(toMovementView),
  };
}

export async function getStockOperation(
  db: DbClient,
  tenantId: string,
  membership: ActiveStaffMembership,
  operationPublicId: string,
): Promise<StockOperationDetailView> {
  const context = await loadBranchContext(db, tenantId, membership);
  return withTenantContext(db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ id: stockOperations.id, locationPublicId: locations.publicId })
      .from(stockOperations)
      .innerJoin(locations, and(eq(locations.tenantId, stockOperations.tenantId), eq(locations.id, stockOperations.locationId)))
      .where(and(eq(stockOperations.tenantId, tenantId), eq(stockOperations.publicId, operationPublicId)))
      .limit(1);
    if (!row) {
      throw new InventoryError("Stock operation not found.", 404, "operation_not_found", "operationPublicId");
    }
    if (!context.branches.some((branch) => branch.publicId === row.locationPublicId)) {
      throw new InventoryError("Your membership does not include this branch.", 403, "branch_not_permitted", "operationPublicId");
    }
    const view = await loadOperationViewInTx(tx, tenantId, row.id);
    const [reversal] = await tx
      .select({ publicId: stockOperations.publicId })
      .from(stockOperations)
      .where(and(eq(stockOperations.tenantId, tenantId), eq(stockOperations.reversesOperationId, row.id)))
      .limit(1);
    return { ...view, reversedByOperationPublicId: reversal?.publicId ?? null };
  });
}

/**
 * Balances per warehouse and item at the cutoff (effective time <= asOf), in
 * the storage unit, with the value only when every movement in the position
 * is valued, plus the coverage of what fed them.
 */
export async function listStockBalances(
  db: DbClient,
  tenantId: string,
  membership: ActiveStaffMembership,
  query: { branch?: unknown; warehouse?: unknown; item?: unknown; q?: unknown; asOf?: unknown },
): Promise<StockBalancesView> {
  const warehouseFilter = optionalText(query.warehouse, "warehouse");
  const itemFilter = optionalText(query.item, "item");
  const search = optionalText(query.q, "q")?.toLocaleLowerCase() ?? null;
  const scope = await readScope(db, tenantId, membership, query.branch);
  return withTenantContext(db, tenantId, async (tx) => {
    const now = await databaseNow(tx);
    const asOf = parseAsOf(query.asOf, now);
    const emptyCoverage = (inScope: number): StockCoverageView => ({
      asOf: iso(asOf),
      computedAt: iso(now),
      feeds: STOCK_SOURCE_FEEDS.map((feed) => ({ ...feed, movementCount: 0, lastEffectiveAt: null })),
      reversalCount: 0,
      recordedAfterCutoffCount: 0,
      warehouses: { inScope, withMovements: 0 },
    });
    if (scope.locationPublicIds.length === 0) {
      return { branch: scope.selection ?? "", asOf: iso(asOf), currency: scope.currency, balances: [], coverage: emptyCoverage(0) };
    }
    const scopeLocations = await tx
      .select()
      .from(locations)
      .where(and(eq(locations.tenantId, tenantId), inArray(locations.publicId, scope.locationPublicIds)));
    const locationIds = scopeLocations.map((location) => location.id);
    const warehouses = await tx
      .select()
      .from(inventoryWarehouses)
      .where(and(eq(inventoryWarehouses.tenantId, tenantId), inArray(inventoryWarehouses.locationId, locationIds)));
    const scopedWarehouses = warehouseFilter ? warehouses.filter((warehouse) => warehouse.publicId === warehouseFilter) : warehouses;
    if (warehouseFilter && scopedWarehouses.length === 0) {
      throw new InventoryError("Warehouse not found in this branch view.", 404, "warehouse_not_found", "warehouse");
    }
    const warehouseIds = scopedWarehouses.map((warehouse) => warehouse.id);
    if (warehouseIds.length === 0) {
      return { branch: scope.selection!, asOf: iso(asOf), currency: scope.currency, balances: [], coverage: emptyCoverage(0) };
    }
    let itemId: string | null = null;
    if (itemFilter) {
      const [item] = await tx
        .select({ id: inventoryItems.id })
        .from(inventoryItems)
        .where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.publicId, itemFilter)))
        .limit(1);
      if (!item) {
        throw new InventoryError("Item not found.", 404, "item_not_found", "item");
      }
      itemId = item.id;
    }
    const conditions: SQL[] = [
      eq(stockMovements.tenantId, tenantId),
      inArray(stockMovements.warehouseId, warehouseIds),
      lte(stockMovements.effectiveAt, asOf),
    ];
    if (itemId) conditions.push(eq(stockMovements.itemId, itemId));
    const positions = await tx
      .select({
        warehouseId: stockMovements.warehouseId,
        itemId: stockMovements.itemId,
        storageUnitId: stockMovements.storageUnitId,
        quantityMicros: sql<string>`sum(${stockMovements.quantityMicros})::text`,
        knownValueMicros: sql<string>`coalesce(sum(${stockMovements.valueMicros}) FILTER (WHERE ${stockMovements.valueStatus} = 'known'), 0)::text`,
        missingCostCount: sql<number>`(count(*) FILTER (WHERE ${stockMovements.valueStatus} = 'missing_cost'))::int`,
        policyPendingCount: sql<number>`(count(*) FILTER (WHERE ${stockMovements.valueStatus} = 'policy_pending'))::int`,
        movementCount: sql<number>`count(*)::int`,
        lastEffectiveAt: sql<string>`to_char(max(${stockMovements.effectiveAt}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
        recordedAfterCutoffCount: sql<number>`(count(*) FILTER (WHERE ${stockMovements.recordedAt} > ${asOf.toISOString()}::timestamptz))::int`,
      })
      .from(stockMovements)
      .where(and(...conditions))
      .groupBy(stockMovements.warehouseId, stockMovements.itemId, stockMovements.storageUnitId);
    const feedRows = await tx
      .select({
        kind: stockOperations.kind,
        movementCount: sql<number>`count(*)::int`,
        lastEffectiveAt: sql<string>`to_char(max(${stockMovements.effectiveAt}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      })
      .from(stockMovements)
      .innerJoin(
        stockOperations,
        and(eq(stockOperations.tenantId, stockMovements.tenantId), eq(stockOperations.id, stockMovements.operationId)),
      )
      .where(and(...conditions))
      .groupBy(stockOperations.kind);

    const itemIds = [...new Set(positions.map((position) => position.itemId))];
    const unitIds = [...new Set(positions.map((position) => position.storageUnitId))];
    const items = itemIds.length
      ? await tx.select().from(inventoryItems).where(and(eq(inventoryItems.tenantId, tenantId), inArray(inventoryItems.id, itemIds)))
      : [];
    const units = unitIds.length
      ? await tx.select().from(inventoryUnits).where(and(eq(inventoryUnits.tenantId, tenantId), inArray(inventoryUnits.id, unitIds)))
      : [];
    const itemsById = new Map(items.map((item) => [item.id, item]));
    const unitsById = new Map(units.map((unit) => [unit.id, unit]));
    const warehousesById = new Map(scopedWarehouses.map((warehouse) => [warehouse.id, warehouse]));
    const locationsById = new Map(scopeLocations.map((location) => [location.id, location]));

    const balances = positions
      .map((position): StockBalanceView => {
        const item = itemsById.get(position.itemId)!;
        const warehouse = warehousesById.get(position.warehouseId)!;
        const location = locationsById.get(warehouse.locationId)!;
        const unit = unitsById.get(position.storageUnitId)!;
        const quantityMicros = BigInt(position.quantityMicros);
        return {
          item: { publicId: item.publicId, nameEn: item.nameEn, nameAr: item.nameAr, status: item.status },
          warehouse: {
            publicId: warehouse.publicId,
            nameEn: warehouse.nameEn,
            nameAr: warehouse.nameAr,
            code: warehouse.code,
            status: warehouse.status,
          },
          branch: { publicId: location.publicId, name: location.name },
          storageUnit: { publicId: unit.publicId, code: unit.code, decimalPlaces: unit.decimalPlaces },
          quantity: microsToDecimalString(quantityMicros),
          quantityDisplay: toDecimalString(fromMicros(quantityMicros), unit.decimalPlaces),
          valuation: valuationView(
            valuePosition({
              knownValueMicros: BigInt(position.knownValueMicros),
              missingCostCount: position.missingCostCount,
              policyPendingCount: position.policyPendingCount,
            }),
            scope.currency,
          ),
          movementCount: position.movementCount,
          lastEffectiveAt: position.lastEffectiveAt,
          recordedAfterCutoffCount: position.recordedAfterCutoffCount,
        };
      })
      .filter(
        (balance) =>
          !search ||
          [balance.item.nameEn, balance.item.nameAr, balance.warehouse.code, balance.warehouse.nameEn, balance.warehouse.nameAr]
            .filter((value): value is string => Boolean(value))
            .some((value) => value.toLocaleLowerCase().includes(search)),
      )
      .sort(
        (a, b) =>
          a.item.nameEn.localeCompare(b.item.nameEn) ||
          a.item.publicId.localeCompare(b.item.publicId) ||
          a.warehouse.code.localeCompare(b.warehouse.code),
      );

    const feedsByKind = new Map(feedRows.map((row) => [row.kind, row]));
    return {
      branch: scope.selection!,
      asOf: iso(asOf),
      currency: scope.currency,
      balances,
      coverage: {
        asOf: iso(asOf),
        computedAt: iso(now),
        feeds: STOCK_SOURCE_FEEDS.map((feed) => ({
          ...feed,
          movementCount: feedsByKind.get(feed.kind)?.movementCount ?? 0,
          lastEffectiveAt: feedsByKind.get(feed.kind)?.lastEffectiveAt ?? null,
        })),
        reversalCount: feedsByKind.get("reversal")?.movementCount ?? 0,
        recordedAfterCutoffCount: positions.reduce((total, position) => total + position.recordedAfterCutoffCount, 0),
        warehouses: {
          inScope: scopedWarehouses.length,
          withMovements: new Set(positions.map((position) => position.warehouseId)).size,
        },
      },
    };
  });
}

function encodeCursor(effectiveAt: Date, sequence: bigint) {
  return Buffer.from(`${effectiveAt.toISOString()}|${sequence.toString()}`, "utf8").toString("base64url");
}

function decodeCursor(value: unknown): { effectiveAt: Date; sequence: bigint } | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string") {
    const [time, sequence] = Buffer.from(value, "base64url").toString("utf8").split("|");
    const effectiveAt = new Date(time ?? "");
    if (!Number.isNaN(effectiveAt.getTime()) && sequence && /^\d{1,19}$/.test(sequence)) {
      return { effectiveAt, sequence: BigInt(sequence) };
    }
  }
  throw new InventoryError("This page link is no longer valid. Start the search again.", 400, "cursor_invalid", "cursor");
}

function parseLimit(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_PAGE_SIZE;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_PAGE_SIZE) {
    throw new InventoryError(`Choose a page size from 1 to ${MAX_PAGE_SIZE}.`, 400, "limit_invalid", "limit");
  }
  return parsed;
}

/**
 * The movement ledger, newest effective time first, up to the cutoff.
 * `q` searches item names, warehouse code, operation, movement and source
 * ids, the source reference and the actor. Each row carries the position's
 * running quantity after it (in effective order).
 */
export async function listStockMovements(
  db: DbClient,
  tenantId: string,
  membership: ActiveStaffMembership,
  query: {
    branch?: unknown;
    warehouse?: unknown;
    item?: unknown;
    kind?: unknown;
    q?: unknown;
    asOf?: unknown;
    cursor?: unknown;
    limit?: unknown;
  },
): Promise<StockMovementsPage> {
  const warehouseFilter = optionalText(query.warehouse, "warehouse");
  const itemFilter = optionalText(query.item, "item");
  const search = optionalText(query.q, "q");
  const kindFilter = optionalText(query.kind, "kind");
  if (kindFilter && !isStockOperationKind(kindFilter)) {
    throw new InventoryError("Choose a stock operation type from the list.", 400, "filter_invalid", "kind");
  }
  const cursor = decodeCursor(query.cursor);
  const limit = parseLimit(query.limit);
  const scope = await readScope(db, tenantId, membership, query.branch);
  return withTenantContext(db, tenantId, async (tx) => {
    const asOf = parseAsOf(query.asOf, await databaseNow(tx));
    if (scope.locationPublicIds.length === 0) {
      return { branch: scope.selection ?? "", asOf: iso(asOf), movements: [], nextCursor: null };
    }
    const conditions: SQL[] = [
      eq(stockMovements.tenantId, tenantId),
      inArray(locations.publicId, scope.locationPublicIds),
      lte(stockMovements.effectiveAt, asOf),
    ];
    if (warehouseFilter) conditions.push(eq(inventoryWarehouses.publicId, warehouseFilter));
    if (itemFilter) conditions.push(eq(inventoryItems.publicId, itemFilter));
    if (kindFilter) conditions.push(eq(stockOperations.kind, kindFilter as StockOperationKind));
    if (search) {
      const pattern = likePattern(search);
      conditions.push(
        or(
          sql`${inventoryItems.nameEn} ILIKE ${pattern}`,
          sql`${inventoryItems.nameAr} ILIKE ${pattern}`,
          sql`${stockMovements.warehouseCode} ILIKE ${pattern}`,
          sql`${stockOperations.publicId} ILIKE ${pattern}`,
          sql`${stockMovements.publicId} ILIKE ${pattern}`,
          sql`${stockOperations.sourcePublicId} ILIKE ${pattern}`,
          sql`${stockOperations.sourceReference} ILIKE ${pattern}`,
          sql`${stockOperations.actorSubject} ILIKE ${pattern}`,
        )!,
      );
    }
    if (cursor) {
      conditions.push(
        sql`(${stockMovements.effectiveAt}, ${stockMovements.ledgerSequence}) < (${cursor.effectiveAt.toISOString()}::timestamptz, ${cursor.sequence.toString()}::bigint)`,
      );
    }
    const rows = await movementQuery(tx)
      .where(and(...conditions))
      .orderBy(desc(stockMovements.effectiveAt), desc(stockMovements.ledgerSequence))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      branch: scope.selection!,
      asOf: iso(asOf),
      movements: page.map((row) => ({ ...toMovementView(row), positionAfter: microsToDecimalString(BigInt(row.positionAfter)) })),
      nextCursor: rows.length > limit && last ? encodeCursor(last.movement.effectiveAt, last.movement.ledgerSequence) : null,
    };
  });
}

/** The database clock, so recorded times and cutoffs never depend on an app server's clock. */
export async function databaseNow(tx: DbClient): Promise<Date> {
  const rows = (await tx.execute(sql`SELECT now() AS now`)) as unknown as Array<{ now: Date | string }>;
  const value = rows[0]!.now;
  return value instanceof Date ? value : new Date(value);
}
