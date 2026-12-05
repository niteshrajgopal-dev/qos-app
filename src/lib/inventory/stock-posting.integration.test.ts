import { sql as drizzleSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/db/schema";
import { staffIdentities, staffLocationScopes, staffMemberships } from "@/db/schema";
import { getIntegrationDatabaseUrl, grantRoleMembership, hasIntegrationDatabase, resetAndMigrate } from "@/db/test-utils";
import { calendarDateInTimeZone } from "@/lib/catalogue/selling-tax-cost";
import { createConversion } from "@/lib/inventory/conversions";
import { auditActions, type IntegrationConnection, rejection, truncateInventory } from "@/lib/inventory/integration-helpers";
import { createItem, getItem, updateItem } from "@/lib/inventory/items";
import { getStockOperation, listStockBalances, listStockMovements } from "@/lib/inventory/stock-ledger";
import { postStockOperation, postStockOperationInTx, reverseStockOperation } from "@/lib/inventory/stock-posting";
import { createUnit } from "@/lib/inventory/units";
import { createWarehouse, getWarehouse, updateWarehouse } from "@/lib/inventory/warehouses";
import type { ActiveStaffMembership } from "@/lib/staff/auth";
import { ALL_BRANCHES } from "@/lib/staff/branch-selection";
import { withTenantContext } from "@/lib/tenant/context";
import { createQuotesTwoLocationTenant } from "@/lib/tenant/fixtures-two-locations";
import { flowerTenantFixture } from "@/lib/tenant/fixtures";
import { createTenantHierarchy } from "@/lib/tenant/repository";

const integrationDescribe = hasIntegrationDatabase() ? describe : describe.skip;

const ADMIN_SUBJECT = "admin.qos201@test";
const USER_SUBJECT = "user.qos201@test";

type AppClient = { db: IntegrationConnection["db"]; sql: postgres.Sql };

/**
 * A connection that runs as qos_app, the role the web app uses, so these tests
 * exercise row-level security and the real table grants (the default test
 * connection is a superuser and would bypass both).
 */
function appClient(max: number): AppClient {
  const sql = postgres(getIntegrationDatabaseUrl(), { max, connection: { role: "qos_app" }, idle_timeout: 5 });
  return { db: drizzle(sql, { schema }) as unknown as IntegrationConnection["db"], sql };
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

integrationDescribe("stock posting service (QOS-201)", () => {
  let db: IntegrationConnection["db"];
  let sql: IntegrationConnection["sql"];
  let app: AppClient;
  let tenantId: string;
  let locationA: { id: string; publicId: string; name: string };
  let locationB: { id: string; publicId: string; name: string };
  let admin: ActiveStaffMembership;
  let warehouseA: string;
  let warehouseB: string;
  let units: { kg: string; g: string; packet: string };
  let flour: string;
  let sugar: string;
  let keySerial = 0;

  beforeAll(async () => {
    const connection = await resetAndMigrate();
    db = connection.db;
    sql = connection.sql;
    await grantRoleMembership(sql, "qos", "qos_app");
    app = appClient(8);
  }, 120_000);

  afterAll(async () => {
    await app.sql.end({ timeout: 5 });
    await sql.end({ timeout: 5 });
  });

  async function membership(subject: string, role: "administrator" | "user", target: string, locationIds: string[] = []) {
    const [identity] = await db.insert(staffIdentities).values({ providerSubject: subject, email: subject }).returning();
    const [row] = await db.insert(staffMemberships).values({ tenantId: target, staffIdentityId: identity!.id, role }).returning();
    for (const locationId of locationIds) {
      await db.insert(staffLocationScopes).values({ tenantId: target, staffMembershipId: row!.id, locationId });
    }
    return { membershipId: row!.id, role, staffIdentityId: identity!.id } satisfies ActiveStaffMembership;
  }

  beforeEach(async () => {
    await truncateInventory(sql);
    const quotes = await createQuotesTwoLocationTenant(db);
    tenantId = quotes.tenant.id;
    locationA = quotes.locationA;
    locationB = quotes.locationB;
    admin = await membership(ADMIN_SUBJECT, "administrator", tenantId);
    warehouseA = (
      await createWarehouse(db, tenantId, admin, ADMIN_SUBJECT, { locationPublicId: locationA.publicId, code: "A-MAIN", nameEn: "A store" })
    ).warehouse.publicId;
    warehouseB = (
      await createWarehouse(db, tenantId, admin, ADMIN_SUBJECT, { locationPublicId: locationB.publicId, code: "B-MAIN", nameEn: "B store" })
    ).warehouse.publicId;
    units = {
      kg: (await createUnit(db, tenantId, admin, ADMIN_SUBJECT, { source: "standard", standardCode: "kg" })).publicId,
      g: (await createUnit(db, tenantId, admin, ADMIN_SUBJECT, { source: "standard", standardCode: "g" })).publicId,
      packet: (
        await createUnit(db, tenantId, admin, ADMIN_SUBJECT, {
          source: "custom",
          code: "packet",
          nameEn: "Packet",
          nameAr: "علبة",
          quantityKind: "pack",
          decimalPlaces: 0,
        })
      ).publicId,
    };
    flour = (
      await createItem(db, tenantId, admin, ADMIN_SUBJECT, { nameEn: "Flour", nameAr: "طحين", kind: "purchased", storageUnitPublicId: units.kg })
    ).item.publicId;
    sugar = (await createItem(db, tenantId, admin, ADMIN_SUBJECT, { nameEn: "Sugar", kind: "purchased", storageUnitPublicId: units.kg })).item
      .publicId;
  });

  const key = () => `test-key-${String(++keySerial).padStart(6, "0")}`;

  function receipt(lines: Array<{ item: string; unit: string; quantity: string; unitCost?: string }>, extra: Record<string, unknown> = {}) {
    const serial = ++keySerial;
    return {
      idempotencyKey: `receipt-${serial}`.padEnd(12, "0"),
      kind: "receipt",
      locationPublicId: locationA.publicId,
      warehousePublicId: warehouseA,
      source: { type: "stock_receipt", publicId: `rcpt_${serial}`, reference: `GRN ${serial}`, locationPublicId: locationA.publicId },
      lines: lines.map((line) => ({ itemPublicId: line.item, unitPublicId: line.unit, quantity: line.quantity, unitCost: line.unitCost })),
      ...extra,
    };
  }

  function waste(item: string, quantity: string, extra: Record<string, unknown> = {}) {
    const serial = ++keySerial;
    return {
      idempotencyKey: `waste-${serial}`.padEnd(12, "0"),
      kind: "waste",
      locationPublicId: locationA.publicId,
      warehousePublicId: warehouseA,
      source: { type: "waste_record", publicId: `waste_${serial}`, locationPublicId: locationA.publicId },
      lines: [{ itemPublicId: item, unitPublicId: units.kg, quantity }],
      ...extra,
    };
  }

  const post = (input: unknown, who: ActiveStaffMembership = admin, subject = ADMIN_SUBJECT) =>
    postStockOperation(app.db, tenantId, who, subject, input);

  async function balance(item: string, asOf?: string) {
    const view = await listStockBalances(app.db, tenantId, admin, { branch: locationA.publicId, item, asOf });
    return view.balances.map((row) => [row.warehouse.code, row.quantity]);
  }

  async function counts() {
    const [row] = await sql<{ operations: number; movements: number; audits: number }[]>`
      SELECT
        (SELECT count(*)::int FROM qos.stock_operations WHERE tenant_id = ${tenantId}) AS operations,
        (SELECT count(*)::int FROM qos.stock_movements WHERE tenant_id = ${tenantId}) AS movements,
        (SELECT count(*)::int FROM qos.tenant_audit_events WHERE tenant_id = ${tenantId} AND entity_type = 'stock_operation') AS audits`;
    return row!;
  }

  async function databaseNow() {
    const [row] = await sql<{ now: string }[]>`SELECT now()::text AS now`;
    return new Date(row!.now);
  }

  /** The start of today in Dubai (both fixture branches), waiting out the first seconds after midnight. */
  async function dubaiDayStart() {
    let now = await databaseNow();
    let start = new Date(`${calendarDateInTimeZone(now, "Asia/Dubai")}T00:00:00+04:00`);
    if (now.getTime() - start.getTime() < 5_000) {
      await sleep(5_000);
      now = await databaseNow();
      start = new Date(`${calendarDateInTimeZone(now, "Asia/Dubai")}T00:00:00+04:00`);
    }
    return { now, start };
  }

  it("posts a receipt once, converts to the storage unit exactly, values it from the document and audits it", async () => {
    await createConversion(db, tenantId, admin, ADMIN_SUBJECT, flour, { fromUnitPublicId: units.packet, toUnitPublicId: units.g, factor: "250" });
    const input = receipt([
      { item: flour, unit: units.packet, quantity: "6", unitCost: "1.25" },
      { item: sugar, unit: units.g, quantity: "1500" },
    ]);
    const before = await balance(flour);
    const result = await post(input);
    expect(result.replayed).toBe(false);
    const operation = result.operation;
    expect(operation.publicId).toMatch(/^stkop_[0-9a-f]{20}$/);
    expect(operation).toMatchObject({
      kind: "receipt",
      branch: { publicId: locationA.publicId, timezone: "Asia/Dubai" },
      warehouse: { publicId: warehouseA, code: "A-MAIN" },
      source: { type: "stock_receipt", publicId: input.source.publicId, reference: input.source.reference },
      actorSubject: ADMIN_SUBJECT,
      actorRole: "administrator",
      reversesOperationPublicId: null,
      policy: { version: "qos-201-interim-1" },
    });
    expect(operation.effectiveAt).toBe(operation.recordedAt);
    expect(operation.movements.map((movement) => movement.lineNumber)).toEqual([1, 2]);
    expect(operation.movements[0]).toMatchObject({
      item: { publicId: flour },
      quantity: "1.5",
      storageUnit: { code: "kg" },
      enteredQuantity: "6",
      enteredUnit: { code: "packet" },
      conversion: { factor: "0.25", path: ["packet", "g", "kg"] },
      valueStatus: "known",
      unitCost: "1.25",
      value: "7.5",
      currency: "AED",
      costSource: "source_document",
      effectiveAt: operation.effectiveAt,
      recordedAt: operation.recordedAt,
      actorSubject: ADMIN_SUBJECT,
    });
    expect(operation.movements[0]!.conversion.rulePublicIds).toHaveLength(1);
    expect(operation.movements[0]!.conversion.rulesOn).toBe(calendarDateInTimeZone(new Date(operation.effectiveAt), "Asia/Dubai"));
    // No cost on the document: the value is missing, never zero.
    expect(operation.movements[1]).toMatchObject({ quantity: "1.5", valueStatus: "missing_cost", value: null, unitCost: null, currency: null });

    expect(before).toEqual([]);
    expect(await balance(flour)).toEqual([["A-MAIN", "1.5"]]);
    expect(await counts()).toEqual({ operations: 1, movements: 2, audits: 1 });
    const audit = (await auditActions(sql, tenantId)).filter((row) => row.entity_type === "stock_operation");
    expect(audit.map((row) => [row.action, row.entity_public_id, row.location_id])).toEqual([
      ["inventory.stock_operation.post", operation.publicId, locationA.id],
    ]);
    expect(await getStockOperation(app.db, tenantId, admin, operation.publicId)).toEqual({ ...operation, reversedByOperationPublicId: null });
  });

  it("returns the original result for a retry after a lost response, and refuses the same key with a different request", async () => {
    const input = receipt([{ item: flour, unit: units.kg, quantity: "2", unitCost: "3" }]);
    const first = await post(input);
    // The client never saw `first` and sends the identical request again.
    const retry = await post(structuredClone(input));
    expect(retry).toEqual({ operation: first.operation, replayed: true });
    expect(await counts()).toEqual({ operations: 1, movements: 1, audits: 1 });
    expect(await balance(flour)).toEqual([["A-MAIN", "2"]]);

    expect(await rejection(post({ ...input, lines: [{ ...input.lines[0], quantity: "3" }] }))).toEqual({
      statusCode: 409,
      code: "idempotency_key_reused",
      field: "idempotencyKey",
    });
    // A new key for an already-posted source is refused with the original operation named.
    const again = await post({ ...input, idempotencyKey: key() }).catch((error: { code: string; detail: unknown }) => error);
    expect(again).toMatchObject({ code: "source_already_posted", detail: { operationPublicId: first.operation.publicId } });
    expect(await counts()).toEqual({ operations: 1, movements: 1, audits: 1 });
  });

  it("posts once when the same request arrives concurrently, and every caller gets the same operation", async () => {
    const input = receipt([{ item: flour, unit: units.kg, quantity: "4", unitCost: "2.5" }]);
    const results = await Promise.all(Array.from({ length: 8 }, () => post(structuredClone(input))));
    const ids = new Set(results.map((result) => result.operation.publicId));
    expect(ids.size).toBe(1);
    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
    expect(results.every((result) => JSON.stringify(result.operation) === JSON.stringify(results[0]!.operation))).toBe(true);
    expect(await counts()).toEqual({ operations: 1, movements: 1, audits: 1 });
    expect(await balance(flour)).toEqual([["A-MAIN", "4"]]);
  });

  it("posts a source document once when two different keys race for it", async () => {
    const input = receipt([{ item: flour, unit: units.kg, quantity: "1" }]);
    const outcomes = await Promise.allSettled([post(input), post({ ...input, idempotencyKey: key() })]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const failed = outcomes.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ statusCode: 409, code: "source_already_posted" });
    expect(await counts()).toEqual({ operations: 1, movements: 1, audits: 1 });
  });

  it("serialises concurrent issues on one position so stock never goes below zero", async () => {
    await post(receipt([{ item: flour, unit: units.kg, quantity: "5" }]));
    const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () => post(waste(flour, "-1"))));
    const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const rejected = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    expect(fulfilled).toHaveLength(5);
    expect(rejected).toHaveLength(3);
    for (const outcome of rejected) {
      expect(outcome.reason).toMatchObject({ statusCode: 409, code: "negative_stock_policy_unresolved", field: "lines.0.quantity" });
    }
    expect(await balance(flour)).toEqual([["A-MAIN", "0"]]);
    expect(await counts()).toEqual({ operations: 6, movements: 6, audits: 6 });
  });

  it("leaves nothing behind when the connection dies before commit, and the retry then posts exactly once", async () => {
    const input = receipt([{ item: flour, unit: units.kg, quantity: "3", unitCost: "1" }]);
    const doomed = appClient(1);
    try {
      await expect(
        withTenantContext(doomed.db, tenantId, async (tx) => {
          const posted = await postStockOperationInTx(tx, tenantId, admin, ADMIN_SUBJECT, input);
          expect(posted.operation.movements).toHaveLength(1);
          // The server process dies after every row is written but before commit.
          const [backend] = (await tx.execute(drizzleSql`SELECT pg_backend_pid() AS pid`)) as unknown as Array<{ pid: number }>;
          await sql`SELECT pg_terminate_backend(${backend!.pid})`;
          // Let the client see the closed socket before it tries to commit.
          await sleep(250);
        }),
      ).rejects.toThrow();
    } finally {
      await doomed.sql.end({ timeout: 1 }).catch(() => undefined);
    }
    expect(await counts()).toEqual({ operations: 0, movements: 0, audits: 0 });
    expect(await balance(flour)).toEqual([]);

    const recovered = await post(input);
    expect(recovered.replayed).toBe(false);
    expect(await post(input)).toEqual({ operation: recovered.operation, replayed: true });
    expect(await counts()).toEqual({ operations: 1, movements: 1, audits: 1 });
    expect(await balance(flour)).toEqual([["A-MAIN", "3"]]);
  });

  it("replays a committed posting from a fresh connection after a restart", async () => {
    const input = receipt([{ item: flour, unit: units.kg, quantity: "2" }]);
    const first = appClient(1);
    const posted = await postStockOperation(first.db, tenantId, admin, ADMIN_SUBJECT, input);
    await first.sql.end({ timeout: 1 });
    const second = appClient(1);
    try {
      expect(await postStockOperation(second.db, tenantId, admin, ADMIN_SUBJECT, input)).toEqual({
        operation: posted.operation,
        replayed: true,
      });
    } finally {
      await second.sql.end({ timeout: 1 });
    }
    expect(await counts()).toEqual({ operations: 1, movements: 1, audits: 1 });
  });

  it("refuses All branches, blanks, other branches' warehouses, archived targets and mismatched sources on the server", async () => {
    const base = receipt([{ item: flour, unit: units.kg, quantity: "1" }]);
    expect(await rejection(post({ ...base, locationPublicId: ALL_BRANCHES }))).toEqual({
      statusCode: 400,
      code: "branch_required",
      field: "locationPublicId",
    });
    expect(await rejection(post({ ...base, locationPublicId: "" }))).toMatchObject({ code: "branch_required" });
    expect(await rejection(post({ ...base, locationPublicId: undefined }))).toMatchObject({ code: "branch_required" });
    expect(await rejection(post({ ...base, locationPublicId: "loc_missing" }))).toMatchObject({ statusCode: 404, code: "location_not_found" });
    expect(await rejection(post({ ...base, warehousePublicId: warehouseB }))).toEqual({
      statusCode: 409,
      code: "warehouse_other_branch",
      field: "warehousePublicId",
    });
    expect(await rejection(post({ ...base, warehousePublicId: "wh_missing" }))).toMatchObject({ statusCode: 404, code: "warehouse_not_found" });
    expect(
      await rejection(post({ ...base, source: { ...base.source, locationPublicId: locationB.publicId } })),
    ).toEqual({ statusCode: 409, code: "source_branch_mismatch", field: "source.locationPublicId" });
    expect(await rejection(post({ ...base, source: { ...base.source, type: "waste_record" } }))).toMatchObject({
      statusCode: 400,
      code: "source_type_invalid",
    });
    expect(await rejection(post({ ...base, source: undefined }))).toMatchObject({ statusCode: 400, code: "source_required" });
    expect(await rejection(post({ ...base, kind: "reversal" }))).toMatchObject({ statusCode: 400, code: "kind_invalid" });
    expect(await rejection(post({ ...base, kind: "transfer" }))).toMatchObject({ statusCode: 400, code: "kind_invalid" });
    expect(await rejection(post({ ...base, idempotencyKey: "short" }))).toMatchObject({ statusCode: 400, code: "idempotency_key_required" });

    const detail = await getWarehouse(db, tenantId, admin, warehouseA);
    await updateWarehouse(db, tenantId, admin, ADMIN_SUBJECT, warehouseA, { expectedVersion: detail.warehouse.version, status: "archived" });
    expect(await rejection(post(base))).toEqual({ statusCode: 409, code: "warehouse_archived", field: "warehousePublicId" });
    expect(await counts()).toEqual({ operations: 0, movements: 0, audits: 0 });
  });

  it("refuses lines the server cannot resolve exactly: units, items, precision, direction and duplicates", async () => {
    const line = { item: flour, unit: units.kg, quantity: "1" };
    const noStorage = (await createItem(db, tenantId, admin, ADMIN_SUBJECT, { nameEn: "Salt", kind: "purchased" })).item.publicId;
    const cases: Array<[unknown, Record<string, unknown>]> = [
      [receipt([{ ...line, unit: units.packet }]), { statusCode: 409, code: "unit_not_convertible", field: "lines.0.unitPublicId" }],
      [receipt([{ ...line, quantity: "1.0001" }]), { statusCode: 400, field: "lines.0.quantity" }],
      [receipt([{ ...line, quantity: "0" }]), { statusCode: 400, code: "quantity_zero" }],
      [receipt([{ ...line, quantity: "-1" }]), { statusCode: 400, code: "direction_not_allowed" }],
      [receipt([{ ...line, quantity: "1e3" }]), { statusCode: 400, code: "quantity_invalid" }],
      [receipt([{ ...line, unitCost: "1.0000001" }]), { statusCode: 400, code: "unit_cost_too_precise" }],
      [receipt([{ ...line, unitCost: "-1" }]), { statusCode: 400, code: "unit_cost_invalid" }],
      [receipt([line, line]), { statusCode: 400, code: "duplicate_item_line" }],
      [receipt([]), { statusCode: 400, code: "lines_required" }],
      [receipt([{ ...line, item: noStorage }]), { statusCode: 409, code: "storage_unit_required" }],
      [receipt([{ ...line, item: "item_missing" }]), { statusCode: 404, code: "item_not_found" }],
      [waste(flour, "1"), { statusCode: 400, code: "direction_not_allowed" }],
      [waste(flour, "-1", { lines: [{ itemPublicId: flour, unitPublicId: units.kg, quantity: "-1", unitCost: "2" }] }), {
        statusCode: 409,
        code: "valuation_policy_unresolved",
      }],
    ];
    for (const [input, expected] of cases) {
      expect(await rejection(post(input)), JSON.stringify(expected)).toMatchObject(expected);
    }
    expect(await counts()).toEqual({ operations: 0, movements: 0, audits: 0 });
  });

  it("refuses users, inactive memberships and memberships of another business", async () => {
    const user = await membership(USER_SUBJECT, "user", tenantId, [locationA.id]);
    expect(await rejection(post(receipt([{ item: flour, unit: units.kg, quantity: "1" }]), user, USER_SUBJECT))).toEqual({
      statusCode: 403,
      code: "posting_not_permitted",
      field: "kind",
    });
    await sql`UPDATE qos.staff_memberships SET status = 'revoked' WHERE id = ${admin.membershipId}`;
    expect(await rejection(post(receipt([{ item: flour, unit: units.kg, quantity: "1" }])))).toEqual({
      statusCode: 403,
      code: "membership_inactive",
      field: undefined,
    });
    await sql`UPDATE qos.staff_memberships SET status = 'active' WHERE id = ${admin.membershipId}`;
    // A role claimed by the caller is ignored: the membership row decides.
    expect(
      await rejection(post(receipt([{ item: flour, unit: units.kg, quantity: "1" }]), { ...user, role: "administrator" }, USER_SUBJECT)),
    ).toMatchObject({ statusCode: 403, code: "posting_not_permitted" });
    const flower = (await createTenantHierarchy(db, flowerTenantFixture())).tenant.id;
    const outsider = await membership("admin.flower201@test", "administrator", flower);
    expect(
      await rejection(post(receipt([{ item: flour, unit: units.kg, quantity: "1" }]), outsider, "admin.flower201@test")),
    ).toMatchObject({ statusCode: 403, code: "membership_inactive" });
    expect(await counts()).toEqual({ operations: 0, movements: 0, audits: 0 });
  });

  it("isolates businesses: another tenant cannot read, replay or post against this tenant's ledger", async () => {
    const posted = await post(receipt([{ item: flour, unit: units.kg, quantity: "2" }]));
    const flower = (await createTenantHierarchy(db, flowerTenantFixture())).tenant;
    const outsider = await membership("admin.flower201@test", "administrator", flower.id);
    const fromFlower = await listStockMovements(app.db, flower.id, outsider, {});
    expect(fromFlower.movements).toEqual([]);
    expect(await rejection(getStockOperation(app.db, flower.id, outsider, posted.operation.publicId))).toMatchObject({
      statusCode: 404,
      code: "operation_not_found",
    });
    // The same key in another business is a different key, and this tenant's warehouse does not exist there.
    const flowerInput = { ...receipt([{ item: flour, unit: units.kg, quantity: "2" }]), idempotencyKey: "receipt-shared-key" };
    await post(flowerInput);
    expect(
      await rejection(postStockOperation(app.db, flower.id, outsider, "admin.flower201@test", flowerInput)),
    ).toMatchObject({ statusCode: 404 });
    const visible = await withTenantContext(app.db, flower.id, (tx) => tx.select().from(schema.stockMovements));
    expect(visible).toEqual([]);
  });

  it("refuses backdating to an earlier business day and times in the future, and accepts earlier times today", async () => {
    const { now, start } = await dubaiDayStart();
    const yesterday = new Date(start.getTime() - 60_000).toISOString();
    expect(
      await rejection(post(receipt([{ item: flour, unit: units.kg, quantity: "1" }], { effectiveAt: yesterday }))),
    ).toEqual({ statusCode: 409, code: "backdate_policy_unresolved", field: "effectiveAt" });
    const later = new Date(now.getTime() + 3_600_000).toISOString();
    expect(await rejection(post(receipt([{ item: flour, unit: units.kg, quantity: "1" }], { effectiveAt: later })))).toEqual({
      statusCode: 400,
      code: "effective_time_in_future",
      field: "effectiveAt",
    });
    expect(
      await rejection(post(receipt([{ item: flour, unit: units.kg, quantity: "1" }], { effectiveAt: "2026-12-04 10:00" }))),
    ).toMatchObject({ statusCode: 400, code: "effective_time_invalid" });
    const morning = await post(receipt([{ item: flour, unit: units.kg, quantity: "1" }], { effectiveAt: start.toISOString() }));
    expect(morning.operation.effectiveAt).toBe(start.toISOString());
    expect(new Date(morning.operation.recordedAt).getTime()).toBeGreaterThanOrEqual(now.getTime());
    expect(await counts()).toEqual({ operations: 1, movements: 1, audits: 1 });
  });

  it("refuses an earlier issue that would overdraw a later point, and the as-of cutoff excludes later movements", async () => {
    const { start } = await dubaiDayStart();
    await post(receipt([{ item: flour, unit: units.kg, quantity: "3", unitCost: "2" }], { effectiveAt: start.toISOString() }));
    const issued = await post(waste(flour, "-2"));
    const issuedAt = new Date(issued.operation.effectiveAt);
    const between = new Date(start.getTime() + Math.floor((issuedAt.getTime() - start.getTime()) / 2));
    const refused = await post(waste(flour, "-2", { effectiveAt: between.toISOString() })).catch(
      (error: { code: string; detail: unknown }) => error,
    );
    expect(refused).toMatchObject({
      code: "negative_stock_policy_unresolved",
      detail: { itemPublicId: flour, balanceAtEffective: "3", lowestLaterBalance: "1", change: "-2" },
    });

    // Before the issue, the position is the receipt alone and its value is known.
    const atBetween = await listStockBalances(app.db, tenantId, admin, { branch: locationA.publicId, asOf: between.toISOString() });
    expect(atBetween.balances).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({ publicId: flour }),
        quantity: "3",
        quantityDisplay: "3.000",
        valuation: { status: "known", value: "6", currency: "AED" },
        movementCount: 1,
        recordedAfterCutoffCount: 1,
      }),
    ]);
    expect(atBetween.coverage).toMatchObject({ asOf: between.toISOString(), recordedAfterCutoffCount: 1 });
    const ledgerAtBetween = await listStockMovements(app.db, tenantId, admin, { branch: locationA.publicId, asOf: between.toISOString() });
    expect(ledgerAtBetween.movements.map((movement) => [movement.operationKind, movement.quantity, movement.positionAfter])).toEqual([
      ["receipt", "3", "3"],
    ]);

    // After the issue, the outbound value is pending a valuation decision, so the position has no total.
    const nowView = await listStockBalances(app.db, tenantId, admin, { branch: locationA.publicId });
    expect(nowView.balances[0]).toMatchObject({
      quantity: "1",
      valuation: { status: "policy_pending", policyPendingCount: 1, missingCostCount: 0 },
      movementCount: 2,
    });
    expect(nowView.coverage.feeds.find((feed) => feed.kind === "waste")).toMatchObject({ connected: false, movementCount: 1 });
    expect(nowView.coverage.feeds.find((feed) => feed.kind === "receipt")).toMatchObject({ connected: false, movementCount: 1 });
    expect(nowView.coverage.warehouses).toEqual({ inScope: 1, withMovements: 1 });
    const ledger = await listStockMovements(app.db, tenantId, admin, { branch: locationA.publicId, item: flour, warehouse: warehouseA });
    expect(ledger.movements.map((movement) => [movement.operationKind, movement.quantity, movement.positionAfter, movement.valueStatus])).toEqual([
      ["waste", "-2", "1", "policy_pending"],
      ["receipt", "3", "3", "known"],
    ]);
  });

  it("keeps balances consistent before and after a reversal, links it both ways and refuses a second reversal", async () => {
    const received = await post(receipt([{ item: flour, unit: units.kg, quantity: "4", unitCost: "1.5" }]));
    await post(receipt([{ item: sugar, unit: units.kg, quantity: "2" }]));
    expect(await balance(flour)).toEqual([["A-MAIN", "4"]]);
    const before = await listStockBalances(app.db, tenantId, admin, { branch: locationA.publicId });

    expect(await rejection(reverseStockOperation(app.db, tenantId, admin, ADMIN_SUBJECT, received.operation.publicId, { idempotencyKey: key() }))).toEqual({
      statusCode: 400,
      code: "reason_required",
      field: "reason",
    });
    const reversalInput = { idempotencyKey: key(), reason: "Delivery note entered twice" };
    const reversal = await reverseStockOperation(app.db, tenantId, admin, ADMIN_SUBJECT, received.operation.publicId, reversalInput);
    expect(reversal.operation).toMatchObject({
      kind: "reversal",
      reason: "Delivery note entered twice",
      reversesOperationPublicId: received.operation.publicId,
      source: { type: "stock_operation", publicId: received.operation.publicId },
    });
    expect(reversal.operation.movements[0]).toMatchObject({
      quantity: "-4",
      enteredQuantity: "-4",
      value: "-6",
      unitCost: "1.5",
      valueStatus: "known",
      costSource: "reversal",
      reversesMovementPublicId: received.operation.movements[0]!.publicId,
    });
    expect(
      await reverseStockOperation(app.db, tenantId, admin, ADMIN_SUBJECT, received.operation.publicId, reversalInput),
    ).toEqual({ operation: reversal.operation, replayed: true });
    expect(
      await rejection(
        reverseStockOperation(app.db, tenantId, admin, ADMIN_SUBJECT, received.operation.publicId, { idempotencyKey: key(), reason: "Again" }),
      ),
    ).toMatchObject({ statusCode: 409, code: "operation_already_reversed" });
    expect(
      await rejection(
        reverseStockOperation(app.db, tenantId, admin, ADMIN_SUBJECT, reversal.operation.publicId, { idempotencyKey: key(), reason: "Undo" }),
      ),
    ).toMatchObject({ statusCode: 409, code: "reversal_not_reversible" });

    expect((await getStockOperation(app.db, tenantId, admin, received.operation.publicId)).reversedByOperationPublicId).toBe(
      reversal.operation.publicId,
    );
    // The flour position is back to zero; sugar is untouched; the earlier cutoff still shows the original.
    const after = await listStockBalances(app.db, tenantId, admin, { branch: locationA.publicId });
    expect(after.balances.map((row) => [row.item.publicId, row.quantity])).toEqual([
      [flour, "0"],
      [sugar, "2"],
    ]);
    expect(after.balances[0]!.valuation).toEqual({ status: "known", value: "0", currency: "AED" });
    expect(after.balances[1]).toEqual(before.balances[1]);
    expect(after.coverage.reversalCount).toBe(1);
    const atBefore = await listStockBalances(app.db, tenantId, admin, { branch: locationA.publicId, asOf: before.asOf });
    expect(atBefore.balances.map((row) => [row.item.publicId, row.quantity])).toEqual([
      [flour, "4"],
      [sugar, "2"],
    ]);
    expect(await counts()).toEqual({ operations: 3, movements: 3, audits: 3 });
    const audit = (await auditActions(sql, tenantId)).filter((row) => row.entity_type === "stock_operation");
    expect(audit.map((row) => row.action)).toEqual([
      "inventory.stock_operation.post",
      "inventory.stock_operation.post",
      "inventory.stock_operation.reverse",
    ]);
  });

  it("refuses a reversal that would take stock below zero", async () => {
    const received = await post(receipt([{ item: flour, unit: units.kg, quantity: "3" }]));
    await post(waste(flour, "-2"));
    expect(
      await rejection(
        reverseStockOperation(app.db, tenantId, admin, ADMIN_SUBJECT, received.operation.publicId, { idempotencyKey: key(), reason: "Wrong" }),
      ),
    ).toMatchObject({ statusCode: 409, code: "negative_stock_policy_unresolved" });
    expect(await balance(flour)).toEqual([["A-MAIN", "1"]]);
  });

  it("scopes reads to permitted branches, and All branches is a read view only", async () => {
    await post(receipt([{ item: flour, unit: units.kg, quantity: "1" }]));
    await post({
      ...receipt([{ item: flour, unit: units.kg, quantity: "7" }]),
      locationPublicId: locationB.publicId,
      warehousePublicId: warehouseB,
      source: { type: "stock_receipt", publicId: "rcpt_b_1", locationPublicId: locationB.publicId },
    });
    const all = await listStockBalances(app.db, tenantId, admin, { branch: ALL_BRANCHES });
    expect(all.balances.map((row) => [row.warehouse.code, row.quantity])).toEqual([
      ["A-MAIN", "1"],
      ["B-MAIN", "7"],
    ]);
    const user = await membership(USER_SUBJECT, "user", tenantId, [locationA.id]);
    const own = await listStockBalances(app.db, tenantId, user, {});
    expect(own.balances.map((row) => [row.warehouse.code, row.quantity])).toEqual([["A-MAIN", "1"]]);
    expect(await rejection(listStockBalances(app.db, tenantId, user, { branch: locationB.publicId }))).toMatchObject({ statusCode: 403 });
    expect(await rejection(listStockMovements(app.db, tenantId, user, { branch: ALL_BRANCHES }))).toMatchObject({ statusCode: 403 });
    const bOperation = (await listStockMovements(app.db, tenantId, admin, { branch: locationB.publicId })).movements[0]!.operationPublicId;
    expect(await rejection(getStockOperation(app.db, tenantId, user, bOperation))).toMatchObject({
      statusCode: 403,
      code: "branch_not_permitted",
    });
  });

  it("searches and pages the ledger with a stable cursor and validates filters", async () => {
    for (let index = 0; index < 5; index += 1) {
      await post(receipt([{ item: index % 2 ? sugar : flour, unit: units.kg, quantity: String(index + 1) }]));
    }
    const first = await listStockMovements(app.db, tenantId, admin, { branch: locationA.publicId, limit: "2" });
    expect(first.movements).toHaveLength(2);
    const second = await listStockMovements(app.db, tenantId, admin, { branch: locationA.publicId, limit: "2", cursor: first.nextCursor });
    const third = await listStockMovements(app.db, tenantId, admin, { branch: locationA.publicId, limit: "2", cursor: second.nextCursor });
    expect(third.nextCursor).toBeNull();
    expect([...first.movements, ...second.movements, ...third.movements].map((movement) => movement.quantity)).toEqual(["5", "4", "3", "2", "1"]);

    expect((await listStockMovements(app.db, tenantId, admin, { branch: locationA.publicId, q: "sug" })).movements).toHaveLength(2);
    expect((await listStockMovements(app.db, tenantId, admin, { branch: locationA.publicId, q: "طحين" })).movements).toHaveLength(3);
    expect((await listStockMovements(app.db, tenantId, admin, { branch: locationA.publicId, q: "100%" })).movements).toHaveLength(0);
    expect((await listStockMovements(app.db, tenantId, admin, { branch: locationA.publicId, kind: "waste" })).movements).toHaveLength(0);
    expect((await listStockBalances(app.db, tenantId, admin, { branch: locationA.publicId, q: "flo" })).balances).toHaveLength(1);

    expect(await rejection(listStockMovements(app.db, tenantId, admin, { cursor: "not-a-cursor" }))).toMatchObject({ code: "cursor_invalid" });
    expect(await rejection(listStockMovements(app.db, tenantId, admin, { limit: "500" }))).toMatchObject({ code: "limit_invalid" });
    expect(await rejection(listStockMovements(app.db, tenantId, admin, { kind: "transfer" }))).toMatchObject({ code: "filter_invalid" });
    expect(await rejection(listStockBalances(app.db, tenantId, admin, { asOf: "yesterday" }))).toMatchObject({ code: "as_of_invalid" });
  });

  it("blocks archiving a held item or a warehouse with history, and changing a storage unit under stock", async () => {
    await post(receipt([{ item: flour, unit: units.kg, quantity: "1" }]));
    const item = await getItem(db, tenantId, flour);
    const archive = await updateItem(db, tenantId, admin, ADMIN_SUBJECT, flour, { expectedVersion: item.item.version, status: "archived" }).catch(
      (error: { statusCode: number; code: string; dependencies: unknown }) => error,
    );
    expect(archive).toMatchObject({ statusCode: 409, code: "item_in_use", dependencies: [{ kind: "stock_balances", count: 1 }] });
    expect(
      await rejection(updateItem(db, tenantId, admin, ADMIN_SUBJECT, flour, { expectedVersion: item.item.version, storageUnitPublicId: units.g })),
    ).toMatchObject({ statusCode: 409, code: "storage_unit_has_stock", field: "storageUnitPublicId" });
    const warehouse = await getWarehouse(db, tenantId, admin, warehouseA);
    expect(warehouse.dependencies).toEqual([{ kind: "stock_movements", count: 1 }]);
    expect(
      await rejection(updateWarehouse(db, tenantId, admin, ADMIN_SUBJECT, warehouseA, { expectedVersion: warehouse.warehouse.version, status: "archived" })),
    ).toMatchObject({ statusCode: 409 });
  });

  it("refuses to change or delete ledger rows, even for the database owner", async () => {
    const posted = await post(receipt([{ item: flour, unit: units.kg, quantity: "1" }]));
    await expect(sql`UPDATE qos.stock_movements SET quantity_micros = 999 WHERE tenant_id = ${tenantId}`).rejects.toThrow(/append-only/);
    await expect(sql`DELETE FROM qos.stock_operations WHERE public_id = ${posted.operation.publicId}`).rejects.toThrow(/append-only/);
    const asApp = await withTenantContext(app.db, tenantId, (tx) =>
      tx.execute(drizzleSql`UPDATE qos.stock_movements SET quantity_micros = 999`),
    ).catch((error: { cause?: { message?: string } }) => error);
    expect((asApp as { cause?: { message?: string } }).cause?.message).toMatch(/permission denied/);
    expect(await balance(flour)).toEqual([["A-MAIN", "1"]]);
  });
});
