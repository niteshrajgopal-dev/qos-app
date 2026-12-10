/**
 * Apply migration 0067 with per-statement logging and drizzle journal recording.
 * Use qosadmin (DATABASE_ADMIN_URL or DATABASE_URL). qos_app cannot ALTER TABLE,
 * CREATE TABLE, ADD CONSTRAINT, ENABLE RLS, GRANT, or CREATE POLICY.
 *
 * SQL and the drizzle ledger insert run in one transaction. Any verification
 * failure rolls the whole transaction back.
 *
 *   npx tsx scripts/apply-0067-payments-service-pilot.ts
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import postgres from "postgres";

const MIGRATION_TAG = "0067_payments_service_pilot";
const MIGRATION_WHEN = 1794000000000;
const PREREQUISITE_TAG = "0066_stock_ledger";
const PREREQUISITE_WHEN = 1793900000000;
const ADVISORY_LOCK_KEY = 867000067;
const EXPECTED_ATTEMPT_COUNT = 8;
const EXPECTED_GRANTS = "INSERT,SELECT,UPDATE";

const HISTORICAL_DISCREPANCY_TAGS = [
  { tag: "0039_ai_photo_candidates", when: 1790900000000 },
  { tag: "0040_agent_run_pinning", when: 1791100000000 },
  { tag: "0041_ai_spend_admission", when: 1791300000000 },
  { tag: "0042_ai_job_queue", when: 1791500000000 },
  { tag: "0043_ai_photo_jobs", when: 1791600000000 },
  { tag: "0044_ai_spend_reconciliation", when: 1791700000000 },
] as const;

const ATTEMPT_COLUMNS = [
  "processing_owner",
  "business_payment_key",
  "payments_merchant_key",
  "payments_merchant_reference",
  "payments_idempotency_key",
  "payments_payment_id",
  "payments_status",
  "payments_correlated_at",
  "needs_reconciliation",
] as const;

const EVENT_COLUMNS = [
  "payments_payment_id",
  "payments_merchant_key",
  "body_sha256",
  "occurred_at",
] as const;

const ATTEMPT_CONSTRAINTS = [
  "storefront_checkout_payment_attempts_processing_owner_check",
  "storefront_checkout_payment_attempts_service_fields_check",
  "storefront_checkout_payment_attempts_payments_id_owner_check",
  "storefront_checkout_payment_attempts_business_key_unique",
] as const;

const REFUND_CONSTRAINTS = [
  "storefront_checkout_payment_refunds_processing_owner_check",
  "storefront_checkout_payment_refunds_status_check",
  "storefront_checkout_payment_refunds_amount_check",
  "storefront_checkout_payment_refunds_currency_check",
  "storefront_checkout_payment_refunds_reversed_check",
  "storefront_checkout_payment_refunds_tenant_public_id_unique",
  "storefront_checkout_payment_refunds_tenant_operation_unique",
  "storefront_checkout_payment_refunds_attempt_fk",
] as const;

const INDEXES = [
  {
    table: "storefront_checkout_payment_attempts",
    name: "storefront_checkout_payment_attempts_payments_payment_id_unique",
  },
  {
    table: "storefront_checkout_payment_attempts",
    name: "storefront_checkout_payment_attempts_service_open_quote_unique",
  },
  {
    table: "storefront_checkout_provider_events",
    name: "storefront_checkout_provider_events_payments_payment_idx",
  },
  {
    table: "storefront_checkout_payment_refunds",
    name: "storefront_checkout_payment_refunds_attempt_idx",
  },
] as const;

type Sql = postgres.Sql;
type Check = { result: "PASS" | "FAIL"; detail?: unknown };

function fileHash(tag: string) {
  return createHash("sha256")
    .update(readFileSync(path.join(process.cwd(), `drizzle/${tag}.sql`)))
    .digest("hex");
}

function fail(message: string, detail?: unknown): never {
  throw new Error(detail ? `${message} ${JSON.stringify(detail)}` : message);
}

async function tableExists(sql: Sql, tableName: string) {
  const [row] = await sql<{ present: boolean }[]>`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = ${"qos"}
        AND table_name = ${tableName}
    ) AS present
  `;
  return Boolean(row?.present);
}

async function columnNames(sql: Sql, tableName: string, expected: readonly string[]) {
  const rows = await sql<{ column_name: string }[]>`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = ${"qos"}
      AND table_name = ${tableName}
      AND column_name = ANY(${expected})
    ORDER BY column_name
  `;
  return rows.map((row) => row.column_name);
}

async function constraintNames(
  sql: Sql,
  tableName: string,
  expected: readonly string[],
) {
  const rows = await sql<{ conname: string }[]>`
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = ${`qos.${tableName}`}::regclass
      AND conname = ANY(${expected})
    ORDER BY conname
  `;
  return rows.map((row) => row.conname);
}

async function indexPresent(sql: Sql, tableName: string, indexName: string) {
  const [row] = await sql<{ present: boolean }[]>`
    SELECT EXISTS (
      SELECT 1
      FROM pg_class idx
      JOIN pg_index i ON i.indexrelid = idx.oid
      JOIN pg_class tbl ON tbl.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = tbl.relnamespace
      WHERE n.nspname = ${"qos"}
        AND tbl.relname = ${tableName}
        AND idx.relname = ${indexName}
    ) AS present
  `;
  return Boolean(row?.present);
}

async function qosAppGrants(sql: Sql, tableName: string) {
  const rows = await sql<{ privilege_type: string }[]>`
    SELECT privilege_type
    FROM information_schema.role_table_grants
    WHERE table_schema = ${"qos"}
      AND table_name = ${tableName}
      AND grantee = ${"qos_app"}
    ORDER BY privilege_type
  `;
  return rows.map((row) => row.privilege_type);
}

async function hashRecorded(sql: Sql, hash: string) {
  const [row] = await sql<{ present: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM drizzle.__drizzle_migrations WHERE hash = ${hash}
    ) AS present
  `;
  return Boolean(row?.present);
}

async function snapshotAttempts(sql: Sql) {
  const rows = await sql<
    {
      public_id: string;
      status: string;
      provider: string;
      provider_mode: string;
      amount_minor: number;
      currency: string;
      provider_reference: string | null;
      provider_idempotency_key: string;
    }[]
  >`
    SELECT public_id,
           status::text AS status,
           provider,
           provider_mode::text AS provider_mode,
           amount_minor,
           currency,
           provider_reference,
           provider_idempotency_key
    FROM qos.storefront_checkout_payment_attempts
    ORDER BY public_id
  `;
  return {
    count: rows.length,
    fingerprint: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
    publicIds: rows.map((row) => row.public_id),
  };
}

async function historicalLedger(sql: Sql) {
  const rows = [];
  for (const entry of HISTORICAL_DISCREPANCY_TAGS) {
    const currentHash = fileHash(entry.tag);
    const [ledger] = await sql<
      { id: number; hash: string; created_at: string }[]
    >`
      SELECT id, hash, created_at
      FROM drizzle.__drizzle_migrations
      WHERE created_at = ${entry.when}
    `;
    rows.push({
      tag: entry.tag,
      journalWhen: entry.when,
      ledgerId: ledger?.id ?? null,
      ledgerCreatedAt: ledger?.created_at ?? null,
      ledgerHashPrefix: ledger?.hash.slice(0, 12) ?? null,
      fileHashPrefix: currentHash.slice(0, 12),
      hashMatches: ledger?.hash === currentHash,
    });
  }
  return rows;
}

async function collectChecks(sql: Sql, input: {
  snapshot: Awaited<ReturnType<typeof snapshotAttempts>>;
  hash0066: string;
  hash0067: string;
  historicalBefore: Awaited<ReturnType<typeof historicalLedger>>;
}) {
  const [who] = await sql<{ user: string; db: string; qos: boolean }[]>`
    SELECT current_user AS user,
           current_database() AS db,
           EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'qos') AS qos
  `;
  const attemptCols = await columnNames(
    sql,
    "storefront_checkout_payment_attempts",
    ATTEMPT_COLUMNS,
  );
  const eventCols = await columnNames(
    sql,
    "storefront_checkout_provider_events",
    EVENT_COLUMNS,
  );
  const refundsPresent = await tableExists(
    sql,
    "storefront_checkout_payment_refunds",
  );
  const attemptCons = await constraintNames(
    sql,
    "storefront_checkout_payment_attempts",
    ATTEMPT_CONSTRAINTS,
  );
  const refundCons = refundsPresent
    ? await constraintNames(
        sql,
        "storefront_checkout_payment_refunds",
        REFUND_CONSTRAINTS,
      )
    : [];
  const indexResults = Object.fromEntries(
    await Promise.all(
      INDEXES.map(async (index) => [
        index.name,
        await indexPresent(sql, index.table, index.name),
      ]),
    ),
  );
  const [rls] = refundsPresent
    ? await sql<{ enabled: boolean; forced: boolean }[]>`
        SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${"qos"}
          AND c.relname = ${"storefront_checkout_payment_refunds"}
      `
    : [undefined];
  const policies = refundsPresent
    ? await sql<{ polname: string }[]>`
        SELECT polname
        FROM pg_policy
        WHERE polrelid = 'qos.storefront_checkout_payment_refunds'::regclass
        ORDER BY polname
      `
    : [];
  const grants = refundsPresent
    ? await qosAppGrants(sql, "storefront_checkout_payment_refunds")
    : [];
  const afterRows = await sql<
    {
      public_id: string;
      status: string;
      provider: string;
      provider_mode: string;
      amount_minor: number;
      currency: string;
      provider_reference: string | null;
      provider_idempotency_key: string;
      processing_owner: string;
      business_payment_key: string | null;
    }[]
  >`
    SELECT public_id,
           status::text AS status,
           provider,
           provider_mode::text AS provider_mode,
           amount_minor,
           currency,
           provider_reference,
           provider_idempotency_key,
           processing_owner,
           business_payment_key
    FROM qos.storefront_checkout_payment_attempts
    ORDER BY public_id
  `;
  const afterFingerprint = createHash("sha256")
    .update(
      JSON.stringify(
        afterRows.map(
          ({ processing_owner: _owner, business_payment_key: _key, ...preserved }) =>
            preserved,
        ),
      ),
    )
    .digest("hex");
  const [ownerStats] = await sql<
    {
      total: number;
      legacy_owner: number;
      service_owner: number;
      keyed: number;
      missing_key: number;
      unexpected_key: number;
    }[]
  >`
    SELECT
      count(*)::int AS total,
      count(*) FILTER (WHERE processing_owner = 'legacy_qos')::int AS legacy_owner,
      count(*) FILTER (WHERE processing_owner = 'payments_service')::int AS service_owner,
      count(*) FILTER (WHERE business_payment_key = 'qos-legacy:' || public_id)::int AS keyed,
      count(*) FILTER (WHERE business_payment_key IS NULL)::int AS missing_key,
      count(*) FILTER (WHERE business_payment_key NOT LIKE 'qos-legacy:%')::int AS unexpected_key
    FROM qos.storefront_checkout_payment_attempts
  `;
  const [dupKeys] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n
    FROM (
      SELECT tenant_id, business_payment_key
      FROM qos.storefront_checkout_payment_attempts
      GROUP BY 1, 2
      HAVING count(*) > 1
    ) d
  `;
  const [ledger0067] = await sql<{ n: number; created_at: string | null }[]>`
    SELECT count(*)::int AS n, min(created_at)::text AS created_at
    FROM drizzle.__drizzle_migrations
    WHERE hash = ${input.hash0067}
  `;
  const applied0066 = await hashRecorded(sql, input.hash0066);
  const historicalAfter = await historicalLedger(sql);
  const historicalUnchanged =
    JSON.stringify(input.historicalBefore) === JSON.stringify(historicalAfter);

  const pass = (ok: boolean, detail?: unknown): Check => ({
    result: ok ? "PASS" : "FAIL",
    ...(detail !== undefined ? { detail } : {}),
  });

  return {
    who,
    historicalAfter,
    checks: {
      connected_qosadmin_qos_db_qos: pass(
        who?.user === "qosadmin" && who.db === "qos_db" && who.qos === true,
        who,
      ),
      drizzle_0066_still_applied: pass(applied0066),
      drizzle_0067_applied_once: pass(
        ledger0067?.n === 1 && ledger0067.created_at === String(MIGRATION_WHEN),
        ledger0067,
      ),
      historical_0039_0044_untouched: pass(historicalUnchanged, {
        before: input.historicalBefore,
        after: historicalAfter,
      }),
      attempt_columns: pass(
        ATTEMPT_COLUMNS.every((name) => attemptCols.includes(name)) &&
          attemptCols.length === ATTEMPT_COLUMNS.length,
        attemptCols,
      ),
      event_columns: pass(
        EVENT_COLUMNS.every((name) => eventCols.includes(name)) &&
          eventCols.length === EVENT_COLUMNS.length,
        eventCols,
      ),
      refunds_table: pass(refundsPresent),
      attempt_constraints: pass(
        ATTEMPT_CONSTRAINTS.every((name) => attemptCons.includes(name)) &&
          attemptCons.length === ATTEMPT_CONSTRAINTS.length,
        attemptCons,
      ),
      refund_constraints: pass(
        REFUND_CONSTRAINTS.every((name) => refundCons.includes(name)) &&
          refundCons.length === REFUND_CONSTRAINTS.length,
        refundCons,
      ),
      indexes: pass(
        INDEXES.every((index) => indexResults[index.name]),
        indexResults,
      ),
      rls_enabled_and_forced: pass(
        Boolean(rls?.enabled) && Boolean(rls?.forced),
        rls,
      ),
      rls_tenant_policy: pass(
        policies.some(
          (row) =>
            row.polname === "storefront_checkout_payment_refunds_tenant_isolation",
        ),
        policies.map((row) => row.polname),
      ),
      qos_app_grants_select_insert_update_only: pass(
        grants.join(",") === EXPECTED_GRANTS,
        grants,
      ),
      existing_attempt_count_preserved: pass(
        ownerStats?.total === EXPECTED_ATTEMPT_COUNT &&
          input.snapshot.count === EXPECTED_ATTEMPT_COUNT,
        { before: input.snapshot.count, after: ownerStats?.total },
      ),
      existing_attempt_payloads_preserved: pass(
        input.snapshot.fingerprint === afterFingerprint,
      ),
      all_eight_legacy_owned: pass(
        ownerStats?.total === 8 &&
          ownerStats.legacy_owner === 8 &&
          ownerStats.service_owner === 0,
        ownerStats,
      ),
      all_eight_legacy_business_keys: pass(
        ownerStats?.keyed === 8 &&
          ownerStats.missing_key === 0 &&
          ownerStats.unexpected_key === 0 &&
          afterRows.every(
            (row) => row.business_payment_key === `qos-legacy:${row.public_id}`,
          ),
        ownerStats,
      ),
      business_keys_unique_per_tenant: pass(dupKeys?.n === 0, dupKeys),
    } satisfies Record<string, Check>,
  };
}

function assertAllPass(checks: Record<string, Check>, phase: string) {
  const failed = Object.entries(checks)
    .filter(([, check]) => check.result === "FAIL")
    .map(([name]) => name);
  if (failed.length > 0) {
    fail(`${phase} verification failed`, failed);
  }
}

function connect(databaseUrl: string) {
  return postgres(databaseUrl, {
    max: 1,
    connect_timeout: 20,
    idle_timeout: 5,
    ssl: databaseUrl.includes("localhost")
      ? false
      : { rejectUnauthorized: true, minVersion: "TLSv1.2" },
  });
}

async function main() {
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(".env");
  }

  const databaseUrl = process.env.DATABASE_ADMIN_URL || process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_ADMIN_URL or DATABASE_URL is required (use qosadmin, not qos_app).",
    );
  }

  const hash0066 = fileHash(PREREQUISITE_TAG);
  const hash0067 = fileHash(MIGRATION_TAG);
  const migrationPath = path.join(process.cwd(), `drizzle/${MIGRATION_TAG}.sql`);
  const migration = readFileSync(migrationPath, "utf8");
  const statements = migration
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean);

  const sql = connect(databaseUrl);
  let outcome: "COMMIT" | "ROLLBACK" | "ABORT" = "ABORT";

  try {
    const [who] = await sql<{ user: string; db: string }[]>`
      SELECT current_user AS user, current_database() AS db
    `;
    if (who?.user !== "qosadmin" || who.db !== "qos_db") {
      fail("Refusing to run unless connected as qosadmin to qos_db.", who);
    }

    const historicalBefore = await historicalLedger(sql);
    const snapshot = await snapshotAttempts(sql);
    const partialColumns = await columnNames(
      sql,
      "storefront_checkout_payment_attempts",
      ATTEMPT_COLUMNS,
    );
    const refundsBefore = await tableExists(
      sql,
      "storefront_checkout_payment_refunds",
    );
    const applied0066 = await hashRecorded(sql, hash0066);
    const applied0067 = await hashRecorded(sql, hash0067);
    const [when0067] = await sql<{ present: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = ${MIGRATION_WHEN}
      ) AS present
    `;

    console.log(
      JSON.stringify(
        {
          step: "precheck",
          user: who.user,
          db: who.db,
          applied0066,
          applied0067,
          when0067Present: when0067?.present ?? false,
          partialAttemptColumns: partialColumns,
          refundsTablePresent: refundsBefore,
          attemptCount: snapshot.count,
          historicalChecksumDiscrepancies: historicalBefore,
          drizzleReplayNote:
            "Installed drizzle-orm PgDialect.migrate compares only the latest ledger created_at to each journal `when`; historical hash mismatches are not replayed.",
        },
        null,
        2,
      ),
    );

    if (!applied0066) fail("Prerequisite 0066 is not applied.");
    if (applied0067 || when0067?.present) {
      fail("0067 is already recorded in the drizzle ledger.");
    }
    if (partialColumns.length > 0 || refundsBefore) {
      fail("Partial 0067 objects already exist.", {
        partialColumns,
        refundsBefore,
      });
    }
    if (snapshot.count !== EXPECTED_ATTEMPT_COUNT) {
      fail(`Expected ${EXPECTED_ATTEMPT_COUNT} payment attempts.`, snapshot);
    }

    try {
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_KEY})`;
        await tx`LOCK TABLE drizzle.__drizzle_migrations IN EXCLUSIVE MODE`;

        const still0066 = await hashRecorded(tx, hash0066);
        const already0067 = await hashRecorded(tx, hash0067);
        const [dupWhen] = await tx<{ present: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = ${MIGRATION_WHEN}
          ) AS present
        `;
        if (!still0066) fail("0066 disappeared under lock.");
        if (already0067 || dupWhen?.present) {
          fail("Concurrent 0067 application detected.");
        }

        for (const [index, statement] of statements.entries()) {
          const label = statement.split("\n")[0]?.slice(0, 80) ?? statement;
          await tx.unsafe(statement);
          console.log(`OK [${index + 1}/${statements.length}]: ${label}`);
        }

        await tx`
          INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
          VALUES (${hash0067}, ${MIGRATION_WHEN})
        `;

        const inTx = await collectChecks(tx, {
          snapshot,
          hash0066,
          hash0067,
          historicalBefore,
        });
        console.log(
          JSON.stringify(
            { step: "in_transaction_verify", checks: inTx.checks },
            null,
            2,
          ),
        );
        assertAllPass(inTx.checks, "in-transaction");
      });
      outcome = "COMMIT";
    } catch (error) {
      outcome = "ROLLBACK";
      throw error;
    }

    const independent = connect(databaseUrl);
    try {
      const after = await collectChecks(independent, {
        snapshot,
        hash0066,
        hash0067,
        historicalBefore,
      });
      console.log(
        JSON.stringify(
          {
            step: "independent_reconnect_verify",
            who: after.who,
            historicalChecksumDiscrepancies: after.historicalAfter,
            checks: after.checks,
          },
          null,
          2,
        ),
      );
      assertAllPass(after.checks, "independent reconnect");
      console.log(
        JSON.stringify({
          status: "ok",
          outcome,
          tag: MIGRATION_TAG,
          hash: hash0067,
          created_at: MIGRATION_WHEN,
          journalRecorded: true,
        }),
      );
    } finally {
      await independent.end({ timeout: 5 });
    }
  } catch (error) {
    console.log(
      JSON.stringify({
        status: "failed",
        outcome,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    throw error;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
