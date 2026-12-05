import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { grantRoleMembership, hasIntegrationDatabase, resetAndMigrate } from "@/db/test-utils";
import { flowerTenantFixture, quotesTenantFixture } from "@/lib/tenant/fixtures";
import { createTenantHierarchy } from "@/lib/tenant/repository";

const integrationDescribe = hasIntegrationDatabase() ? describe : describe.skip;

const TAG = "0066_stock_ledger";
const TABLES = ["stock_operations", "stock_movements"] as const;

type Journal = { entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }> };

describe("stock ledger migration journal (0066)", () => {
  it("is journalled as idx 66 directly after 0065, with every idx and when strictly increasing", () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), "drizzle/meta/_journal.json"), "utf8")) as Journal;
    const position = journal.entries.findIndex((entry) => entry.tag === TAG);
    expect(position).toBeGreaterThan(0);
    expect(journal.entries[position]).toEqual({ idx: 66, version: "7", when: 1793900000000, tag: TAG, breakpoints: true });
    expect(journal.entries[position - 1]).toMatchObject({ idx: 65, when: 1793800000000 });
    expect(journal.entries.filter((entry) => entry.idx === 66)).toHaveLength(1);
    for (let index = 1; index < journal.entries.length; index += 1) {
      expect(journal.entries[index]!.idx).toBeGreaterThan(journal.entries[index - 1]!.idx);
      expect(journal.entries[index]!.when).toBeGreaterThan(journal.entries[index - 1]!.when);
    }
  });

  it("is additive: two append-only tenant tables with forced RLS, SELECT and INSERT grants only, and no seed rows", () => {
    const sql = readFileSync(path.join(process.cwd(), `drizzle/${TAG}.sql`), "utf8");
    expect(sql.split("\n")[0]).toMatch(/^-- MANUAL \(Nitesh\)/);
    for (const table of TABLES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS "qos"."${table}"`);
      expect(sql).toContain(`ALTER TABLE "qos"."${table}" ENABLE ROW LEVEL SECURITY`);
      expect(sql).toContain(`ALTER TABLE "qos"."${table}" FORCE ROW LEVEL SECURITY`);
      expect(sql).toContain(`REVOKE ALL ON TABLE "qos"."${table}" FROM qos_app`);
      expect(sql).toContain(`GRANT SELECT, INSERT ON TABLE "qos"."${table}" TO qos_app`);
      expect(sql).toContain(`CREATE POLICY "${table}_tenant_isolation"`);
      expect(sql).toContain(`BEFORE UPDATE OR DELETE ON qos.${table}`);
    }
    expect(sql).toContain('"stock_operations_tenant_idempotency_unique" UNIQUE ("tenant_id", "idempotency_key")');
    expect(sql).toContain('"stock_operations_source_unique" UNIQUE ("tenant_id", "source_type", "source_public_id")');
    expect(sql).not.toMatch(/GRANT[^;]*(UPDATE|DELETE|TRUNCATE)/);
    expect(sql).not.toMatch(/^\s*INSERT INTO/m);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE)\b/m);
    expect(sql).not.toMatch(/^\s*DROP\b/m);
    expect(sql).not.toMatch(/stock_balances|CREATE TABLE[^;]*balance/i);
  });
});

integrationDescribe("stock ledger migration (0066)", () => {
  let sql: Awaited<ReturnType<typeof resetAndMigrate>>["sql"];
  let db: Awaited<ReturnType<typeof resetAndMigrate>>["db"];

  beforeAll(async () => {
    const connection = await resetAndMigrate();
    sql = connection.sql;
    db = connection.db;
    await grantRoleMembership(sql, "qos", "qos_app");
  }, 120_000);

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("forces RLS with one tenant policy and grants qos_app only SELECT and INSERT", async () => {
    for (const table of TABLES) {
      const [rls] = await sql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = ${`qos.${table}`}::regclass`;
      expect(rls, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const policies = await sql<{ policyname: string }[]>`
        SELECT policyname FROM pg_policies WHERE schemaname = 'qos' AND tablename = ${table}`;
      expect(policies.map((row) => row.policyname)).toEqual([`${table}_tenant_isolation`]);
      const grants = await sql<{ privilege_type: string }[]>`
        SELECT privilege_type FROM information_schema.role_table_grants
        WHERE table_schema = 'qos' AND table_name = ${table} AND grantee = 'qos_app' ORDER BY privilege_type`;
      expect(grants.map((row) => row.privilege_type), table).toEqual(["INSERT", "SELECT"]);
    }
  });

  it("enforces the ledger checks, refuses every change after insert and isolates tenants", async () => {
    const tenantA = (await createTenantHierarchy(db, quotesTenantFixture())).tenant;
    const tenantB = (await createTenantHierarchy(db, flowerTenantFixture())).tenant;
    const [location] = await sql<{ id: string }[]>`SELECT id FROM qos.locations WHERE tenant_id = ${tenantA.id} LIMIT 1`;
    const [otherLocation] = await sql<{ id: string }[]>`
      INSERT INTO qos.locations (tenant_id, brand_id, public_id, name, slug, timezone)
      SELECT tenant_id, brand_id, 'loc_other_0066', 'Other', 'other-0066', timezone FROM qos.locations WHERE id = ${location!.id}
      RETURNING id`;
    const [warehouse] = await sql<{ id: string }[]>`
      INSERT INTO qos.inventory_warehouses (tenant_id, public_id, location_id, code, name_en, provenance)
      VALUES (${tenantA.id}, 'wh_main_0066', ${location!.id}, 'MAIN', 'Main', 'operator_entered') RETURNING id`;
    const [unit] = await sql<{ id: string }[]>`
      INSERT INTO qos.inventory_units (tenant_id, public_id, code, name_en, name_ar, quantity_kind, standard_code, decimal_places, provenance)
      VALUES (${tenantA.id}, 'unit_kg_0066', 'kg', 'Kilogram', 'كيلوغرام', 'mass', 'kg', 3, 'operator_entered') RETURNING id`;
    const [item] = await sql<{ id: string }[]>`
      INSERT INTO qos.inventory_items (tenant_id, public_id, name_en, kind, storage_unit_id, provenance)
      VALUES (${tenantA.id}, 'item_flour_0066', 'Flour', 'purchased', ${unit!.id}, 'operator_entered') RETURNING id`;

    const operation = (overrides: Record<string, unknown> = {}) => ({
      tenant_id: tenantA.id,
      public_id: "stkop_one",
      kind: "receipt",
      location_id: location!.id,
      warehouse_id: warehouse!.id,
      idempotency_key: "key-0066-one",
      request_hash: "a".repeat(64),
      source_type: "stock_receipt",
      source_public_id: "rcpt_1",
      effective_at: "2026-12-04T08:00:00Z",
      recorded_at: "2026-12-04T08:00:00Z",
      actor_subject: "admin@test",
      actor_role: "administrator",
      line_count: 1,
      policy: JSON.stringify({ version: "qos-201-interim-1" }),
      ...overrides,
    });
    const insertOperation = (overrides: Record<string, unknown> = {}) =>
      sql`INSERT INTO qos.stock_operations ${sql(operation(overrides))} RETURNING id`;

    // A movement's branch must be its warehouse's branch.
    await expect(insertOperation({ location_id: otherLocation!.id })).rejects.toThrow(/stock_operations_warehouse_location_fk/);
    await expect(insertOperation({ effective_at: "2026-12-04T08:03:00Z" })).rejects.toThrow(/stock_operations_not_future_check/);
    await expect(insertOperation({ kind: "reversal" })).rejects.toThrow(/stock_operations_reversal_check/);
    await expect(insertOperation({ kind: "transfer" })).rejects.toThrow(/stock_operations_kind_check/);
    const [op] = await insertOperation();
    await expect(insertOperation({ public_id: "stkop_two" })).rejects.toThrow(/stock_operations_tenant_idempotency_unique/);
    await expect(insertOperation({ public_id: "stkop_two", idempotency_key: "key-0066-two" })).rejects.toThrow(
      /stock_operations_source_unique/,
    );

    const movement = (overrides: Record<string, unknown> = {}) => ({
      tenant_id: tenantA.id,
      public_id: "stkmv_one",
      operation_id: op!.id,
      line_number: 1,
      location_id: location!.id,
      warehouse_id: warehouse!.id,
      warehouse_code: "MAIN",
      item_id: item!.id,
      quantity_micros: 2_000_000,
      storage_unit_id: unit!.id,
      entered_quantity_micros: 2_000_000,
      entered_unit_id: unit!.id,
      conversion: JSON.stringify({ factor: "1", path: ["kg"], rulePublicIds: [], rulesOn: "2026-12-04" }),
      value_status: "missing_cost",
      effective_at: "2026-12-04T08:00:00Z",
      recorded_at: "2026-12-04T08:00:00Z",
      actor_subject: "admin@test",
      ...overrides,
    });
    const insertMovement = (overrides: Record<string, unknown> = {}) =>
      sql`INSERT INTO qos.stock_movements ${sql(movement(overrides))} RETURNING id`;
    // Postgres reports whichever of the two zero checks it evaluates first.
    await expect(insertMovement({ quantity_micros: 0 })).rejects.toThrow(/stock_movements_(entered_)?quantity_check/);
    const [zeroCheck] = await sql<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'stock_movements_quantity_check'`;
    expect(zeroCheck!.def).toBe("CHECK ((quantity_micros <> 0))");
    await expect(insertMovement({ entered_quantity_micros: -1 })).rejects.toThrow(/stock_movements_entered_quantity_check/);
    // A known value needs the value, currency and cost source; a missing one has none of them.
    await expect(insertMovement({ value_status: "known" })).rejects.toThrow(/stock_movements_value_check/);
    await expect(insertMovement({ value_micros: 0 })).rejects.toThrow(/stock_movements_value_check/);
    await expect(insertMovement({ currency: "AED" })).rejects.toThrow(/stock_movements_value_check/);
    await expect(insertMovement({ value_status: "policy_pending", cost_source: "source_document" })).rejects.toThrow(
      /stock_movements_value_check/,
    );
    await expect(insertMovement({ ledger_sequence: 1 })).rejects.toThrow(/ledger_sequence/);
    await insertMovement();

    await expect(sql`UPDATE qos.stock_movements SET quantity_micros = 1`).rejects.toThrow(/append-only/);
    await expect(sql`UPDATE qos.stock_operations SET reason = 'edited'`).rejects.toThrow(/append-only/);
    await expect(sql`DELETE FROM qos.stock_movements`).rejects.toThrow(/append-only/);
    await expect(sql`DELETE FROM qos.stock_operations`).rejects.toThrow(/append-only/);

    const asApp = (tenantId: string, statement: (tx: typeof sql) => Promise<unknown>) =>
      sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL ROLE qos_app");
        await tx`SELECT set_config('qos.current_tenant_id', ${tenantId}, true)`;
        return statement(tx as unknown as typeof sql);
      });
    for (const table of TABLES) {
      expect((await asApp(tenantB.id, (tx) => tx.unsafe(`SELECT id FROM qos.${table}`))) as unknown[], table).toHaveLength(0);
      expect((await asApp(tenantA.id, (tx) => tx.unsafe(`SELECT id FROM qos.${table}`))) as unknown[], table).toHaveLength(1);
      await expect(asApp(tenantA.id, (tx) => tx.unsafe(`DELETE FROM qos.${table}`)), table).rejects.toThrow(/permission denied/);
      await expect(asApp(tenantA.id, (tx) => tx.unsafe(`UPDATE qos.${table} SET actor_subject = 'x'`)), table).rejects.toThrow(
        /permission denied/,
      );
      await expect(asApp(tenantA.id, (tx) => tx.unsafe(`TRUNCATE qos.${table}`)), table).rejects.toThrow(/permission denied/);
    }
    await expect(
      asApp(tenantB.id, (tx) => tx`INSERT INTO qos.stock_operations ${tx(operation({ public_id: "stkop_sneak", idempotency_key: "key-0066-sneak", source_public_id: "rcpt_sneak" }))}`),
    ).rejects.toThrow(/row-level security/);
  });
});
