import { readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  grantRoleMembership,
  hasIntegrationDatabase,
  resetAndMigrate,
  runAsRole,
} from "@/db/test-utils";
import { defaultStorefrontDraftConfig } from "@/lib/storefront/default-theme";
import { createStorefront } from "@/lib/storefront/storefronts";
import { flowerTenantFixture, quotesTenantFixture } from "@/lib/tenant/fixtures";
import { createTenantHierarchy } from "@/lib/tenant/repository";

const integrationDescribe = hasIntegrationDatabase() ? describe : describe.skip;

const TAG = "0068_storefront_payment_settings";

type Journal = {
  entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
};

function readJournal() {
  return JSON.parse(
    readFileSync(path.join(process.cwd(), "drizzle/meta/_journal.json"), "utf8"),
  ) as Journal;
}

describe("storefront payment settings migration journal (0068)", () => {
  it("is journalled as idx 68 directly after 0067", () => {
    const journal = readJournal();
    const position = journal.entries.findIndex((entry) => entry.tag === TAG);
    expect(position).toBeGreaterThan(0);
    expect(journal.entries[position]).toEqual({
      idx: 68,
      version: "7",
      when: 1794100000000,
      tag: TAG,
      breakpoints: true,
    });
    expect(journal.entries[position - 1]).toMatchObject({
      idx: 67,
      tag: "0067_payments_service_pilot",
      when: 1794000000000,
    });
    expect(journal.entries.filter((entry) => entry.idx === 68)).toHaveLength(1);
  });

  it("is a manual, additive migration that only creates one tenant-isolated table", () => {
    const sql = readFileSync(path.join(process.cwd(), `drizzle/${TAG}.sql`), "utf8");
    expect(sql.split("\n")[0]).toMatch(/^-- MANUAL \(Nitesh\)/);
    expect(sql).toContain(`CREATE TABLE IF NOT EXISTS "qos"."storefront_payment_settings"`);
    expect(sql).toContain(`ALTER TABLE "qos"."storefront_payment_settings" FORCE ROW LEVEL SECURITY`);
    expect(sql).toContain(`GRANT SELECT, INSERT, UPDATE ON TABLE "qos"."storefront_payment_settings" TO qos_app`);
    expect(sql).not.toMatch(/GRANT[^;]*(DELETE|TRUNCATE)/);
    expect(sql).not.toMatch(/^\s*(DELETE|DROP|UPDATE|INSERT INTO)\b/m);
    for (const statement of sql.match(/^ALTER TABLE "qos"\."([a-z_]+)"/gm) ?? []) {
      expect(statement).toContain(`"storefront_payment_settings"`);
    }
    for (const identifier of sql.match(/"[a-z0-9_]+"/g) ?? []) {
      expect(identifier.length - 2, identifier).toBeLessThanOrEqual(63);
    }
  });
});

integrationDescribe("storefront payment settings table (0068)", () => {
  let connection: Awaited<ReturnType<typeof resetAndMigrate>>;
  let quotesTenantId: string;
  let flowerTenantId: string;
  let quotesStorefrontId: string;

  beforeAll(async () => {
    connection = await resetAndMigrate();
    const { db, sql } = connection;
    const quotes = await createTenantHierarchy(db, quotesTenantFixture());
    const flower = await createTenantHierarchy(db, flowerTenantFixture());
    quotesTenantId = quotes.tenant.id;
    flowerTenantId = flower.tenant.id;
    const storefront = await createStorefront(db, quotesTenantId, {
      brandPublicId: quotes.brand.publicId,
      internalName: "Quotes 0068",
      slug: "quotes-0068",
      defaultLocale: "en",
      supportedLocales: ["en", "ar"],
      draftConfig: defaultStorefrontDraftConfig("hospitality"),
      locationPublicIds: [quotes.location.publicId],
    });
    const [row] = await sql<{ id: string }[]>`
      SELECT id FROM qos.storefronts WHERE public_id = ${storefront.publicId}`;
    quotesStorefrontId = row!.id;
    const [{ current_user: currentUser }] = await sql<{ current_user: string }[]>`SELECT current_user`;
    await grantRoleMembership(sql, currentUser, "qos_app");
  }, 180_000);

  afterAll(async () => {
    await connection.sql.end({ timeout: 5 });
  });

  const row = (overrides: Record<string, unknown> = {}) => ({
    tenant_id: quotesTenantId,
    storefront_id: quotesStorefrontId,
    config_version: 1,
    settings: JSON.stringify({ schemaVersion: 1 }),
    saved_by_subject: "admin@test",
    ...overrides,
  });

  it("allows one draft per storefront, unique versions and consistent publish fields", async () => {
    const { sql } = connection;
    await sql`INSERT INTO qos.storefront_payment_settings ${sql(row())}`;
    await expect(sql`INSERT INTO qos.storefront_payment_settings ${sql(row({ config_version: 2 }))}`).rejects.toThrow(
      /storefront_payment_settings_one_draft_unique/,
    );
    await expect(
      sql`INSERT INTO qos.storefront_payment_settings ${sql(row({ config_version: 0, state: "published" }))}`,
    ).rejects.toThrow(/config_version_check/);
    await expect(
      sql`INSERT INTO qos.storefront_payment_settings ${sql(row({ config_version: 5, state: "published" }))}`,
    ).rejects.toThrow(/storefront_payment_settings_published_check/);
    await expect(
      sql`INSERT INTO qos.storefront_payment_settings ${sql(row({ config_version: 5, state: "retired" }))}`,
    ).rejects.toThrow(/storefront_payment_settings_state_check/);

    await sql`UPDATE qos.storefront_payment_settings
      SET state = 'published', published_at = now(), published_by_subject = 'admin@test'
      WHERE storefront_id = ${quotesStorefrontId} AND config_version = 1`;
    await expect(
      sql`INSERT INTO qos.storefront_payment_settings ${sql(row({ config_version: 1 }))}`,
    ).rejects.toThrow(/storefront_payment_settings_version_unique/);
  });

  it("refuses any change to a published version", async () => {
    const { sql } = connection;
    await expect(
      sql`UPDATE qos.storefront_payment_settings SET settings = '{}'::jsonb
        WHERE storefront_id = ${quotesStorefrontId} AND config_version = 1`,
    ).rejects.toThrow(/published storefront payment settings are immutable/);
    await expect(
      sql`UPDATE qos.storefront_payment_settings SET state = 'draft', published_at = NULL, published_by_subject = NULL
        WHERE storefront_id = ${quotesStorefrontId} AND config_version = 1`,
    ).rejects.toThrow(/immutable/);
  });

  it("isolates settings by tenant for qos_app, with no delete grant", async () => {
    const { sql } = connection;
    const grants = await sql<{ privilege_type: string }[]>`
      SELECT privilege_type FROM information_schema.role_table_grants
      WHERE table_schema = 'qos' AND table_name = 'storefront_payment_settings' AND grantee = 'qos_app'
      ORDER BY privilege_type`;
    expect(grants.map((grant) => grant.privilege_type)).toEqual(["INSERT", "SELECT", "UPDATE"]);

    await runAsRole(sql, "qos_app", async () => {
      await sql`SELECT set_config('qos.current_tenant_id', ${flowerTenantId}, false)`;
      expect(await sql`SELECT id FROM qos.storefront_payment_settings`).toHaveLength(0);
      await expect(
        sql`INSERT INTO qos.storefront_payment_settings ${sql(row({ config_version: 2 }))}`,
      ).rejects.toThrow(/row-level security/);

      await sql`SELECT set_config('qos.current_tenant_id', ${quotesTenantId}, false)`;
      expect(await sql`SELECT id FROM qos.storefront_payment_settings`).toHaveLength(1);
      await expect(sql`DELETE FROM qos.storefront_payment_settings`).rejects.toThrow(/permission denied/);
      await sql`SELECT set_config('qos.current_tenant_id', '', false)`;
    });
  });
});
