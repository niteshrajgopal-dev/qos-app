import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createIntegrationDb,
  grantRoleMembership,
  hasIntegrationDatabase,
  runAsRole,
} from "@/db/test-utils";
import { flowerTenantFixture, quotesTenantFixture } from "@/lib/tenant/fixtures";
import { createTenantHierarchy } from "@/lib/tenant/repository";

const integrationDescribe = hasIntegrationDatabase() ? describe : describe.skip;

const TAG = "0067_payments_service_pilot";

type Journal = {
  entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
};

function readJournal() {
  return JSON.parse(
    readFileSync(path.join(process.cwd(), "drizzle/meta/_journal.json"), "utf8"),
  ) as Journal;
}

describe("payments service pilot migration journal (0067)", () => {
  it("is journalled as idx 67 directly after 0066", () => {
    const journal = readJournal();
    const position = journal.entries.findIndex((entry) => entry.tag === TAG);
    expect(position).toBeGreaterThan(0);
    expect(journal.entries[position]).toEqual({
      idx: 67,
      version: "7",
      when: 1794000000000,
      tag: TAG,
      breakpoints: true,
    });
    expect(journal.entries[position - 1]).toMatchObject({ idx: 66, tag: "0066_stock_ledger" });
    expect(journal.entries.filter((entry) => entry.idx === 67)).toHaveLength(1);
  });

  it("is a manual, additive migration with one keyed backfill and a tenant-isolated refunds table", () => {
    const sql = readFileSync(path.join(process.cwd(), `drizzle/${TAG}.sql`), "utf8");
    expect(sql.split("\n")[0]).toMatch(/^-- MANUAL \(Nitesh\)/);
    expect(sql).toContain(`"processing_owner" text DEFAULT 'legacy_qos' NOT NULL`);
    expect(sql.match(/^UPDATE /gm)).toHaveLength(1);
    expect(sql).toContain(
      `SET "business_payment_key" = 'qos-legacy:' || "public_id" WHERE "business_payment_key" IS NULL`,
    );
    expect(sql).toContain(`ALTER TABLE "qos"."storefront_checkout_payment_refunds" FORCE ROW LEVEL SECURITY`);
    expect(sql).toContain(`REVOKE ALL ON TABLE "qos"."storefront_checkout_payment_refunds" FROM qos_app`);
    expect(sql).toContain(
      `GRANT SELECT, INSERT, UPDATE ON TABLE "qos"."storefront_checkout_payment_refunds" TO qos_app`,
    );
    expect(sql).not.toMatch(/GRANT[^;]*(DELETE|TRUNCATE)/);
    expect(sql).not.toMatch(/^\s*(DELETE|DROP)\b/m);
    expect(sql).not.toMatch(/^\s*INSERT INTO/m);
    for (const identifier of sql.match(/"[a-z0-9_]+"/g) ?? []) {
      expect(identifier.length - 2, identifier).toBeLessThanOrEqual(63);
    }
  });
});

integrationDescribe("payments service pilot migration upgrade (0067)", () => {
  let connection: Awaited<ReturnType<typeof createIntegrationDb>>;
  let tempDir: string;
  let quotesTenantId: string;
  let flowerTenantId: string;

  const legacyAttempt = (tenantId: string, publicId: string, overrides: Record<string, unknown> = {}) => ({
    tenant_id: tenantId,
    customer_user_id: "customer_0067",
    quote_id: "00000000-0000-4000-8000-000000000067",
    basket_id: "00000000-0000-4000-8000-000000000068",
    public_id: publicId,
    status: "succeeded",
    provider: "stripe",
    provider_mode: "sandbox",
    amount_minor: 3600,
    currency: "AED",
    quote_snapshot: JSON.stringify({ totalMinor: 3600 }),
    provider_reference: `cs_test_${publicId}`,
    provider_idempotency_key: `${tenantId}:${publicId}`,
    return_url: "https://quotes.dev.qosapp.com/checkout/success",
    cancel_url: "https://quotes.dev.qosapp.com/checkout/cancel",
    ...overrides,
  });

  beforeAll(async () => {
    connection = await createIntegrationDb();
    const { sql, db } = connection;
    await sql`DROP SCHEMA IF EXISTS qos CASCADE`;
    await sql`DROP SCHEMA IF EXISTS drizzle CASCADE`;

    tempDir = mkdtempSync(path.join(os.tmpdir(), "qos-0067-"));
    cpSync(path.join(process.cwd(), "drizzle"), tempDir, { recursive: true });
    const journal = readJournal();
    journal.entries = journal.entries.filter((entry) => entry.idx < 67);
    writeFileSync(path.join(tempDir, "meta/_journal.json"), JSON.stringify(journal));
    await migrate(db, { migrationsFolder: tempDir });

    quotesTenantId = (await createTenantHierarchy(db, quotesTenantFixture())).tenant.id;
    flowerTenantId = (await createTenantHierarchy(db, flowerTenantFixture())).tenant.id;

    // Rows shaped exactly as the currently deployed image writes them; the
    // quote, basket and customer chain is irrelevant to this upgrade.
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`INSERT INTO qos.storefront_checkout_payment_attempts ${tx(
        legacyAttempt(quotesTenantId, "pa_legacy_paid"),
      )}`;
      await tx`INSERT INTO qos.storefront_checkout_payment_attempts ${tx(
        legacyAttempt(quotesTenantId, "pa_legacy_open", {
          status: "provider_handoff",
          quote_id: "00000000-0000-4000-8000-000000000069",
        }),
      )}`;
    });

    await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
    await grantRoleMembership(sql, "qos", "qos_app");
  }, 180_000);

  afterAll(async () => {
    rmSync(tempDir, { recursive: true, force: true });
    await connection.sql.end({ timeout: 5 });
  });

  it("leaves every existing attempt with its legacy owner and a unique obligation key", async () => {
    const rows = await connection.sql<
      { public_id: string; processing_owner: string; business_payment_key: string; status: string }[]
    >`SELECT public_id, processing_owner, business_payment_key, status::text AS status
      FROM qos.storefront_checkout_payment_attempts ORDER BY public_id`;

    expect(rows).toEqual([
      {
        public_id: "pa_legacy_open",
        processing_owner: "legacy_qos",
        business_payment_key: "qos-legacy:pa_legacy_open",
        status: "provider_handoff",
      },
      {
        public_id: "pa_legacy_paid",
        processing_owner: "legacy_qos",
        business_payment_key: "qos-legacy:pa_legacy_paid",
        status: "succeeded",
      },
    ]);
  });

  it("keeps inserts from the currently deployed image working as legacy attempts", async () => {
    const { sql } = connection;
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`INSERT INTO qos.storefront_checkout_payment_attempts ${tx(
        legacyAttempt(flowerTenantId, "pa_old_image", {
          quote_id: "00000000-0000-4000-8000-000000000070",
        }),
      )}`;
    });

    const [row] = await sql<{ processing_owner: string; needs_reconciliation: boolean }[]>`
      SELECT processing_owner, needs_reconciliation FROM qos.storefront_checkout_payment_attempts
      WHERE public_id = 'pa_old_image'`;
    expect(row).toEqual({ processing_owner: "legacy_qos", needs_reconciliation: false });
  });

  it("enforces owner, correlation and unresolved-obligation rules in the database", async () => {
    const { sql } = connection;
    const service = (publicId: string, overrides: Record<string, unknown> = {}) =>
      legacyAttempt(quotesTenantId, publicId, {
        status: "pending",
        provider_reference: null,
        processing_owner: "payments_service",
        business_payment_key: `qos:ten_quotes_dev:${publicId}`,
        payments_merchant_key: "quotes",
        payments_merchant_reference: "quotes-sandbox",
        payments_idempotency_key: `qos.ten_quotes_dev.${publicId}.create`,
        quote_id: "00000000-0000-4000-8000-000000000071",
        ...overrides,
      });
    const insert = (values: Record<string, unknown>) =>
      sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`INSERT INTO qos.storefront_checkout_payment_attempts ${tx(values)}`;
      });

    await expect(insert(service("pa_svc_bad_owner", { processing_owner: "stripe" }))).rejects.toThrow(
      /processing_owner_check/,
    );
    await expect(insert(service("pa_svc_no_key", { business_payment_key: null }))).rejects.toThrow(
      /service_fields_check/,
    );
    await expect(
      insert(service("pa_svc_session", { provider_reference: "cs_test_should_not_exist" })),
    ).rejects.toThrow(/service_fields_check/);
    await expect(
      insert(
        legacyAttempt(quotesTenantId, "pa_legacy_with_payment_id", {
          quote_id: "00000000-0000-4000-8000-000000000072",
          payments_payment_id: "d1e2b01b-c495-435d-9166-4a327893f0a2",
        }),
      ),
    ).rejects.toThrow(/payments_id_owner_check/);
    await expect(
      insert(
        legacyAttempt(quotesTenantId, "pa_dup_key", {
          quote_id: "00000000-0000-4000-8000-000000000073",
          business_payment_key: "qos-legacy:pa_legacy_paid",
        }),
      ),
    ).rejects.toThrow(/business_key_unique/);

    await insert(service("pa_svc_one"));
    await expect(insert(service("pa_svc_two"))).rejects.toThrow(/storefront_checkout_payment_attempts_service_open_quote_unique/);
    await sql`UPDATE qos.storefront_checkout_payment_attempts SET status = 'failed' WHERE public_id = 'pa_svc_one'`;
    await insert(service("pa_svc_two"));
  });

  it("isolates refunds by tenant for qos_app with no delete grant", async () => {
    const { sql } = connection;
    const [attempt] = await sql<{ id: string }[]>`
      SELECT id FROM qos.storefront_checkout_payment_attempts WHERE public_id = 'pa_legacy_paid'`;

    const grants = await sql<{ privilege_type: string }[]>`
      SELECT privilege_type FROM information_schema.role_table_grants
      WHERE table_schema = 'qos' AND table_name = 'storefront_checkout_payment_refunds' AND grantee = 'qos_app'
      ORDER BY privilege_type`;
    expect(grants.map((row) => row.privilege_type)).toEqual(["INSERT", "SELECT", "UPDATE"]);

    const refund = (tenantId: string) => ({
      tenant_id: tenantId,
      payment_attempt_id: attempt!.id,
      public_id: "prf_0067",
      processing_owner: "legacy_qos",
      operation_id: "refund-0067",
      request_hash: "a".repeat(64),
      amount_minor: 1000,
      currency: "AED",
      requested_by_subject: "admin@test",
    });

    await runAsRole(sql, "qos_app", async () => {
      await sql`SELECT set_config('qos.current_tenant_id', ${flowerTenantId}, false)`;
      await expect(
        sql`INSERT INTO qos.storefront_checkout_payment_refunds ${sql(refund(quotesTenantId))}`,
      ).rejects.toThrow(/row-level security/);

      await sql`SELECT set_config('qos.current_tenant_id', ${quotesTenantId}, false)`;
      await sql`INSERT INTO qos.storefront_checkout_payment_refunds ${sql(refund(quotesTenantId))}`;
      await expect(
        sql`DELETE FROM qos.storefront_checkout_payment_refunds WHERE public_id = 'prf_0067'`,
      ).rejects.toThrow(/permission denied/);
      await expect(
        sql`UPDATE qos.storefront_checkout_payment_refunds SET status = 'succeeded', reversed_at = now() WHERE public_id = 'prf_0067'`,
      ).rejects.toThrow(/storefront_checkout_payment_refunds_reversed_check/);
      await sql`UPDATE qos.storefront_checkout_payment_refunds SET status = 'failed', reversed_at = now() WHERE public_id = 'prf_0067'`;

      await sql`SELECT set_config('qos.current_tenant_id', ${flowerTenantId}, false)`;
      const visible = await sql`SELECT id FROM qos.storefront_checkout_payment_refunds`;
      expect(visible).toHaveLength(0);
      await sql`SELECT set_config('qos.current_tenant_id', '', false)`;
    });
  });
});
