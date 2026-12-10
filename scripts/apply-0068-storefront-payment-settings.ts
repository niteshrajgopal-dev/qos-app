/**
 * Migration 0068 (QOS-243 storefront payment settings).
 *
 * Default: read-only preflight. Nothing is written.
 * --apply (with CONFIRM_APPLY_0068=yes): DDL and the drizzle ledger insert run in
 * one transaction. Any failed check rolls everything back. After commit, a fresh
 * connection re-verifies the result.
 *
 *   npx tsx scripts/apply-0068-storefront-payment-settings.ts
 *   CONFIRM_APPLY_0068=yes npx tsx scripts/apply-0068-storefront-payment-settings.ts --apply
 *
 * Requires DATABASE_ADMIN_URL (qosadmin). Deliberately does not read .env.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import postgres from "postgres";

const MIGRATION_TAG = "0068_storefront_payment_settings";
const MIGRATION_WHEN = 1794100000000;
const PREREQ_TAG = "0067_payments_service_pilot";
const PREREQ_WHEN = 1794000000000;
// sha256 of the working-tree bytes (CRLF, core.autocrlf=true), the same convention
// used to record 0067 (ledger 4f3e91275254). The LF git blob hashes to 4ca262c2…
const EXPECTED_FILE_SHA256 =
  "284698794f6fde2607e378f554811a8b3b5df49dc1cf5740770324800809b92b";
const ADVISORY_LOCK_KEY = 867000068;
const TABLE = "storefront_payment_settings";
const TABLE_REF = "qos.storefront_payment_settings";
const FREEZE_FN = "storefront_payment_settings_freeze_published";
const POLICY = "storefront_payment_settings_tenant_isolation";
const EXPECTED_COLUMNS = [
  "config_version",
  "created_at",
  "draft_revision",
  "id",
  "published_at",
  "published_by_subject",
  "saved_by_subject",
  "schema_version",
  "settings",
  "state",
  "storefront_id",
  "tenant_id",
  "updated_at",
];
const EXPECTED_CONSTRAINTS = [
  "storefront_payment_settings_config_version_check",
  "storefront_payment_settings_draft_revision_check",
  "storefront_payment_settings_published_check",
  "storefront_payment_settings_state_check",
  "storefront_payment_settings_storefront_fk",
  "storefront_payment_settings_version_unique",
];
const EXPECTED_INDEXES = [
  "storefront_payment_settings_one_draft_unique",
  "storefront_payment_settings_tenant_id_idx",
];
const EXPECTED_GRANTS = "INSERT,SELECT,UPDATE";

type Sql = postgres.Sql | postgres.TransactionSql;
type Check = { result: "PASS" | "FAIL"; detail?: unknown };
type LedgerRow = { id: number; hash: string; created_at: string };
type Snapshot = Awaited<ReturnType<typeof snapshot>>;

const sha256 = (input: string | Buffer) =>
  createHash("sha256").update(input).digest("hex");

const check = (ok: boolean, detail?: unknown): Check => ({
  result: ok ? "PASS" : "FAIL",
  ...(detail !== undefined ? { detail } : {}),
});

const sameSet = (a: readonly string[], b: readonly string[]) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

const repoPath = (rel: string) => path.join(process.cwd(), rel);
const fileHash = (tag: string) =>
  sha256(readFileSync(repoPath(`drizzle/${tag}.sql`)));
const statements = () =>
  readFileSync(repoPath(`drizzle/${MIGRATION_TAG}.sql`), "utf8")
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean);

function fail(message: string, detail?: unknown): never {
  throw new Error(detail ? `${message} ${JSON.stringify(detail)}` : message);
}

function assertAllPass(checks: Record<string, Check>, phase: string) {
  const failed = Object.entries(checks)
    .filter(([, c]) => c.result === "FAIL")
    .map(([name]) => name);
  if (failed.length > 0) fail(`${phase} verification failed`, failed);
}

function connect(url: string) {
  return postgres(url, {
    max: 1,
    connect_timeout: 20,
    idle_timeout: 5,
    ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
  });
}

function journalState() {
  const journal = JSON.parse(
    readFileSync(repoPath("drizzle/meta/_journal.json"), "utf8"),
  ) as { entries: { when: number; tag: string }[] };
  const target = journal.entries.find((e) => e.tag === MIGRATION_TAG);
  const prereq = journal.entries.find((e) => e.tag === PREREQ_TAG);
  const last = journal.entries.at(-1);
  return {
    targetWhen: target?.when ?? null,
    prereqWhen: prereq?.when ?? null,
    lastTag: last?.tag ?? null,
    ok:
      target?.when === MIGRATION_WHEN &&
      prereq?.when === PREREQ_WHEN &&
      last?.tag === MIGRATION_TAG,
  };
}

async function who(sql: Sql) {
  const [row] = await sql<{ user: string; db: string }[]>`
    SELECT current_user AS user, current_database() AS db`;
  return row!;
}

async function snapshot(sql: Sql) {
  const ledger = await sql<LedgerRow[]>`
    SELECT id, hash, created_at::text AS created_at
    FROM drizzle.__drizzle_migrations
    ORDER BY id`;
  const storefronts = await sql<Record<string, unknown>[]>`
    SELECT id::text, tenant_id::text, public_id, status::text AS status,
           version, active_release_id::text
    FROM qos.storefronts
    ORDER BY id`;
  const attempts = await sql<Record<string, unknown>[]>`
    SELECT public_id, status::text AS status, processing_owner, business_payment_key,
           amount_minor, currency, provider_reference, return_url, cancel_url
    FROM qos.storefront_checkout_payment_attempts
    ORDER BY public_id`;
  return {
    ledger: [...ledger] as LedgerRow[],
    ledgerCount: ledger.length,
    ledgerFp: sha256(JSON.stringify(ledger)),
    storefrontCount: storefronts.length,
    storefrontFp: sha256(JSON.stringify(storefronts)),
    attemptCount: attempts.length,
    attemptFp: sha256(JSON.stringify(attempts)),
  };
}

async function objectState(sql: Sql) {
  const [row] = await sql<
    {
      table_present: boolean;
      fn: boolean;
      trig: boolean;
      policy: boolean;
      rls: boolean | null;
      forced: boolean | null;
    }[]
  >`
    SELECT to_regclass(${TABLE_REF}) IS NOT NULL AS table_present,
      EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'qos' AND p.proname = ${FREEZE_FN}
      ) AS fn,
      EXISTS (
        SELECT 1 FROM pg_trigger t
        WHERE t.tgrelid = to_regclass(${TABLE_REF})
          AND t.tgname = ${FREEZE_FN} AND NOT t.tgisinternal AND t.tgenabled <> 'D'
      ) AS trig,
      EXISTS (
        SELECT 1 FROM pg_policy
        WHERE polrelid = to_regclass(${TABLE_REF}) AND polname = ${POLICY}
      ) AS policy,
      (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass(${TABLE_REF})) AS rls,
      (SELECT relforcerowsecurity FROM pg_class WHERE oid = to_regclass(${TABLE_REF})) AS forced`;
  return row!;
}

async function shape(sql: Sql) {
  const columns = await sql<{ column_name: string }[]>`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'qos' AND table_name = ${TABLE}
    ORDER BY column_name`;
  const constraints = await sql<{ conname: string }[]>`
    SELECT conname FROM pg_constraint
    WHERE conrelid = to_regclass(${TABLE_REF}) AND contype IN ('c', 'f', 'u')
    ORDER BY conname`;
  const indexes = await sql<{ indexname: string }[]>`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'qos' AND tablename = ${TABLE}`;
  const grants = await sql<{ privilege_type: string }[]>`
    SELECT privilege_type FROM information_schema.role_table_grants
    WHERE table_schema = 'qos' AND table_name = ${TABLE} AND grantee = 'qos_app'
    ORDER BY privilege_type`;
  return {
    columns: columns.map((r) => r.column_name),
    constraints: constraints.map((r) => r.conname),
    indexes: indexes.map((r) => r.indexname),
    grants: grants.map((r) => r.privilege_type).join(","),
  };
}

async function preflight(sql: Sql) {
  const w = await who(sql);
  const snap = await snapshot(sql);
  const obj = await objectState(sql);
  const journal = journalState();
  const prereqHash = fileHash(PREREQ_TAG);
  const targetHash = fileHash(MIGRATION_TAG);
  const checks = {
    connected_qosadmin_qos_db: check(
      w.user === "qosadmin" && w.db === "qos_db",
      w,
    ),
    file_0068_sha256_matches_reviewed: check(
      targetHash === EXPECTED_FILE_SHA256,
      targetHash.slice(0, 12),
    ),
    journal_entries_match: check(journal.ok, journal),
    prereq_0067_recorded: check(
      snap.ledger.some(
        (r) => r.hash === prereqHash && r.created_at === String(PREREQ_WHEN),
      ),
      { prereqHashPrefix: prereqHash.slice(0, 12) },
    ),
    target_not_recorded: check(
      !snap.ledger.some(
        (r) =>
          r.hash === EXPECTED_FILE_SHA256 ||
          r.created_at === String(MIGRATION_WHEN),
      ),
    ),
    no_ledger_rows_after_0067: check(
      snap.ledger.every((r) => Number(r.created_at) <= PREREQ_WHEN),
    ),
    no_partial_objects: check(
      !obj.table_present && !obj.fn && !obj.trig && !obj.policy,
      obj,
    ),
    storefronts_observed: check(true, { count: snap.storefrontCount }),
    attempts_observed: check(true, { count: snap.attemptCount }),
  } satisfies Record<string, Check>;
  return { checks, snap, obj, journal };
}

async function postChecks(sql: Sql, before: Snapshot) {
  const w = await who(sql);
  const snap = await snapshot(sql);
  const obj = await objectState(sql);
  const sh = await shape(sql);
  const settingsRows = obj.table_present
    ? (
        await sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM qos.storefront_payment_settings`
      )[0]!.n
    : null;
  const targetRows = snap.ledger.filter(
    (r) =>
      r.hash === EXPECTED_FILE_SHA256 && r.created_at === String(MIGRATION_WHEN),
  );
  const checks = {
    connected_qosadmin_qos_db: check(
      w.user === "qosadmin" && w.db === "qos_db",
      w,
    ),
    ledger_target_recorded_once: check(targetRows.length === 1, targetRows.length),
    ledger_prior_rows_unchanged: check(
      sha256(JSON.stringify(snap.ledger.slice(0, before.ledgerCount))) ===
        before.ledgerFp,
    ),
    ledger_one_new_row: check(snap.ledgerCount === before.ledgerCount + 1, {
      before: before.ledgerCount,
      after: snap.ledgerCount,
    }),
    prereq_0067_still_recorded: check(
      snap.ledger.some(
        (r) =>
          r.hash === fileHash(PREREQ_TAG) && r.created_at === String(PREREQ_WHEN),
      ),
    ),
    table_present: check(obj.table_present),
    columns_exact: check(sameSet(sh.columns, EXPECTED_COLUMNS), sh.columns),
    constraints_exact: check(
      sameSet(sh.constraints, EXPECTED_CONSTRAINTS),
      sh.constraints,
    ),
    indexes_present: check(
      EXPECTED_INDEXES.every((i) => sh.indexes.includes(i)),
      sh.indexes,
    ),
    freeze_function_and_trigger: check(obj.fn && obj.trig, { fn: obj.fn, trig: obj.trig }),
    rls_enabled_and_forced: check(Boolean(obj.rls) && Boolean(obj.forced), {
      rls: obj.rls,
      forced: obj.forced,
    }),
    tenant_policy_present: check(obj.policy),
    qos_app_grants_exact: check(sh.grants === EXPECTED_GRANTS, sh.grants),
    settings_rows_zero: check(settingsRows === 0, settingsRows),
    storefronts_unchanged: check(
      snap.storefrontCount === before.storefrontCount &&
        snap.storefrontFp === before.storefrontFp,
      { before: before.storefrontCount, after: snap.storefrontCount },
    ),
    attempts_unchanged: check(
      snap.attemptCount === before.attemptCount &&
        snap.attemptFp === before.attemptFp,
      { before: before.attemptCount, after: snap.attemptCount },
    ),
  } satisfies Record<string, Check>;
  return { checks, who: w, snap };
}

async function main() {
  const apply = process.argv.includes("--apply");
  if (apply && process.env.CONFIRM_APPLY_0068 !== "yes") {
    fail("Refusing to apply: set CONFIRM_APPLY_0068=yes together with --apply.");
  }
  const databaseUrl = process.env.DATABASE_ADMIN_URL;
  if (!databaseUrl) {
    fail("DATABASE_ADMIN_URL is required (qosadmin). .env is intentionally not read.");
  }

  const sql = connect(databaseUrl);
  try {
    const pre = await sql.begin("read only", (tx) => preflight(tx));
    console.log(
      JSON.stringify(
        {
          step: "preflight",
          mode: apply ? "apply" : "read_only",
          checks: pre.checks,
          journal: pre.journal,
        },
        null,
        2,
      ),
    );
    assertAllPass(pre.checks, "preflight");

    if (!apply) {
      console.log(JSON.stringify({ status: "preflight_ok", wroteNothing: true }));
      return;
    }

    const steps = statements();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_KEY})`;
      await tx`LOCK TABLE drizzle.__drizzle_migrations IN EXCLUSIVE MODE`;

      const locked = await snapshot(tx);
      if (
        locked.ledgerFp !== pre.snap.ledgerFp ||
        locked.storefrontFp !== pre.snap.storefrontFp ||
        locked.attemptFp !== pre.snap.attemptFp
      ) {
        fail("State changed since preflight; nothing applied.");
      }
      const obj = await objectState(tx);
      if (obj.table_present || obj.fn || obj.trig || obj.policy) {
        fail("Partial 0068 objects appeared under lock; nothing applied.");
      }

      for (const [index, statement] of steps.entries()) {
        await tx.unsafe(statement);
        console.log(
          `OK [${index + 1}/${steps.length}]: ${statement.split("\n")[0]?.slice(0, 80)}`,
        );
      }

      await tx`
        INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
        VALUES (${EXPECTED_FILE_SHA256}, ${MIGRATION_WHEN})`;

      const inTx = await postChecks(tx, pre.snap);
      console.log(
        JSON.stringify({ step: "in_transaction_verify", checks: inTx.checks }, null, 2),
      );
      assertAllPass(inTx.checks, "in-transaction");
    });
    console.log(JSON.stringify({ step: "committed", tag: MIGRATION_TAG }));

    const independent = connect(databaseUrl);
    try {
      const after = await postChecks(independent, pre.snap);
      console.log(
        JSON.stringify(
          { step: "independent_reconnect_verify", who: after.who, checks: after.checks },
          null,
          2,
        ),
      );
      assertAllPass(after.checks, "independent reconnect");
      console.log(
        JSON.stringify({
          status: "ok",
          tag: MIGRATION_TAG,
          hash: EXPECTED_FILE_SHA256,
          created_at: MIGRATION_WHEN,
        }),
      );
    } finally {
      await independent.end({ timeout: 5 });
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exit(1);
});
