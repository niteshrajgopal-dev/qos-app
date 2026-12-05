import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { staffIdentities, staffLocationScopes, staffMemberships } from "@/db/schema";
import { grantRoleMembership, hasIntegrationDatabase, resetAndMigrate } from "@/db/test-utils";
import { truncateInventory } from "@/lib/inventory/integration-helpers";
import { createItem } from "@/lib/inventory/items";
import { postStockOperation } from "@/lib/inventory/stock-posting";
import { createUnit } from "@/lib/inventory/units";
import { createWarehouse } from "@/lib/inventory/warehouses";
import type { ActiveStaffMembership } from "@/lib/staff/auth";
import { createQuotesTwoLocationTenant } from "@/lib/tenant/fixtures-two-locations";
import { flowerTenantFixture } from "@/lib/tenant/fixtures";
import { createTenantHierarchy } from "@/lib/tenant/repository";

import { GET as getBalances } from "./balances/route";
import { GET as getMovements } from "./movements/route";
import { GET as getOperation } from "./operations/[operationPublicId]/route";

const staffMocks = vi.hoisted(() => ({ requireStaffIdentity: vi.fn() }));

vi.mock("@/lib/staff/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/staff/auth")>();
  return { ...actual, requireStaffIdentity: staffMocks.requireStaffIdentity };
});

const integrationDescribe = hasIntegrationDatabase() ? describe : describe.skip;

const ADMIN = "admin.stock-routes@test";
const USER = "user.stock-routes@test";
const OUTSIDER = "admin.flower-stock-routes@test";

function as(subject: string) {
  staffMocks.requireStaffIdentity.mockResolvedValue({ subject, email: subject });
}

const get = (query = "") => new Request(`http://localhost/test${query}`);

integrationDescribe("stock read routes (QOS-201)", () => {
  let db: Awaited<ReturnType<typeof resetAndMigrate>>["db"];
  let sql: Awaited<ReturnType<typeof resetAndMigrate>>["sql"];
  let tenantId: string;
  let flowerId: string;
  let locationA: { id: string; publicId: string };
  let locationB: { id: string; publicId: string };
  let operationA: string;
  let operationB: string;

  beforeAll(async () => {
    const connection = await resetAndMigrate();
    db = connection.db;
    sql = connection.sql;
    await grantRoleMembership(sql, "qos", "qos_app");
  }, 120_000);

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  async function member(target: string, subject: string, role: "administrator" | "user", locationIds: string[] = []) {
    const [identity] = await db.insert(staffIdentities).values({ providerSubject: subject, email: subject }).returning();
    const [row] = await db.insert(staffMemberships).values({ tenantId: target, staffIdentityId: identity!.id, role }).returning();
    for (const locationId of locationIds) {
      await db.insert(staffLocationScopes).values({ tenantId: target, staffMembershipId: row!.id, locationId });
    }
    return { membershipId: row!.id, role, staffIdentityId: identity!.id } satisfies ActiveStaffMembership;
  }

  beforeEach(async () => {
    await truncateInventory(sql);
    staffMocks.requireStaffIdentity.mockReset();
    const quotes = await createQuotesTwoLocationTenant(db);
    tenantId = quotes.tenant.id;
    locationA = quotes.locationA;
    locationB = quotes.locationB;
    const admin = await member(tenantId, ADMIN, "administrator");
    await member(tenantId, USER, "user", [locationA.id]);
    flowerId = (await createTenantHierarchy(db, flowerTenantFixture())).tenant.id;
    await member(flowerId, OUTSIDER, "administrator");

    const kg = (await createUnit(db, tenantId, admin, ADMIN, { source: "standard", standardCode: "kg" })).publicId;
    const flour = (await createItem(db, tenantId, admin, ADMIN, { nameEn: "Flour", kind: "purchased", storageUnitPublicId: kg })).item.publicId;
    const post = async (location: { publicId: string }, code: string, quantity: string) => {
      const warehouse = (await createWarehouse(db, tenantId, admin, ADMIN, { locationPublicId: location.publicId, code, nameEn: code })).warehouse
        .publicId;
      return (
        await postStockOperation(db, tenantId, admin, ADMIN, {
          idempotencyKey: `route-${code}-key`,
          kind: "receipt",
          locationPublicId: location.publicId,
          warehousePublicId: warehouse,
          source: { type: "stock_receipt", publicId: `rcpt_${code}`, locationPublicId: location.publicId },
          lines: [{ itemPublicId: flour, unitPublicId: kg, quantity, unitCost: "2" }],
        })
      ).operation.publicId;
    };
    operationA = await post(locationA, "A-MAIN", "3");
    operationB = await post(locationB, "B-MAIN", "5");
  });

  it("returns balances, movements and an operation for the requested branch", async () => {
    as(ADMIN);
    const balances = await getBalances(get(`?branch=${locationA.publicId}`), { params: Promise.resolve({ tenantId }) });
    expect(balances.status).toBe(200);
    const balancesBody = await balances.json();
    expect(balancesBody.balances.map((row: { warehouse: { code: string }; quantity: string }) => [row.warehouse.code, row.quantity])).toEqual([
      ["A-MAIN", "3"],
    ]);
    expect(balancesBody.coverage.feeds.every((feed: { connected: boolean }) => feed.connected === false)).toBe(true);

    const all = await getMovements(get("?branch=all&limit=1"), { params: Promise.resolve({ tenantId }) });
    const allBody = await all.json();
    expect(allBody.movements).toHaveLength(1);
    expect(allBody.nextCursor).toEqual(expect.any(String));

    const operation = await getOperation(get(), { params: Promise.resolve({ tenantId, operationPublicId: operationA }) });
    expect(operation.status).toBe(200);
    expect(await operation.json()).toMatchObject({ publicId: operationA, kind: "receipt", reversedByOperationPublicId: null });
  });

  it("keeps a branch-scoped user to their branch and refuses other businesses", async () => {
    as(USER);
    const own = await getBalances(get(), { params: Promise.resolve({ tenantId }) });
    expect((await own.json()).balances).toHaveLength(1);
    expect((await getBalances(get(`?branch=${locationB.publicId}`), { params: Promise.resolve({ tenantId }) })).status).toBe(403);
    expect((await getMovements(get("?branch=all"), { params: Promise.resolve({ tenantId }) })).status).toBe(403);
    const hidden = await getOperation(get(), { params: Promise.resolve({ tenantId, operationPublicId: operationB }) });
    expect(hidden.status).toBe(403);
    expect(await hidden.json()).toMatchObject({ code: "branch_not_permitted" });

    as(OUTSIDER);
    expect((await getBalances(get(), { params: Promise.resolve({ tenantId }) })).status).toBe(403);
    const foreign = await getOperation(get(), { params: Promise.resolve({ tenantId: flowerId, operationPublicId: operationA }) });
    expect(foreign.status).toBe(404);
  });

  it("answers typed 400s for unreadable filters", async () => {
    as(ADMIN);
    const asOf = await getBalances(get("?asOf=yesterday"), { params: Promise.resolve({ tenantId }) });
    expect(asOf.status).toBe(400);
    expect(await asOf.json()).toMatchObject({ code: "as_of_invalid", field: "asOf" });
    const cursor = await getMovements(get("?cursor=nope"), { params: Promise.resolve({ tenantId }) });
    expect(await cursor.json()).toMatchObject({ code: "cursor_invalid" });
  });
});

describe("stock routes are read-only", () => {
  it("export GET only, and no route under the stock API can post or edit stock", () => {
    const root = path.join(process.cwd(), "src/app/api/tenants/[tenantId]/inventory/stock");
    for (const relative of ["balances/route.ts", "movements/route.ts", "operations/[operationPublicId]/route.ts"]) {
      const source = readFileSync(path.join(root, relative), "utf8");
      expect(source, relative).toMatch(/export async function GET\(/);
      expect(source, relative).not.toMatch(/export async function (POST|PUT|PATCH|DELETE)\(/);
      expect(source, relative).not.toMatch(/stock-posting/);
    }
    expect(existsSync(path.join(root, "route.ts"))).toBe(false);
  });
});
