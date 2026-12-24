import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { verifyPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { staffAuthAccounts, staffAuthUsers } from "@/db/schema";
import {
  grantRoleMembership,
  hasIntegrationDatabase,
  integrationDatabaseUrl,
  resetAndMigrate,
} from "@/db/test-utils";
import {
  ensureDevStaffAdmin,
  readDevStaffAdminSeedInput,
  requireExplicitAuthSecret,
} from "@/lib/seed/dev-staff-admin";
import { applyStaffPasswordCredential } from "@/lib/staff/staff-password-credential";

// SHA-256 digests of the retired shared-admin password, shared-admin email,
// and predictable auth-secret fallback. Only digests are kept in source so the
// scan never re-embeds the values it guards against.
const FORBIDDEN_EMBEDDED_SHA256 = new Set([
  "ff2d5c0da896b7d87c10bc0a09f9039c8666d876edbced75be22cd3f7a223dde",
  "b812f393b96a9f18eb32f00b3a51e0d02217d31b30437b087e83dc6c3579e250",
  "dcb99491af200c50d4aeb185abf6f3b199c0748edf96e914f30c900b6ac6c61a",
]);

const SEED_EMAIL = "staff.shared@example.test";
const SEED_PASSWORD = "SharedAdmin!2026-test";
const ROTATED_PASSWORD = "RotatedAdmin!2026-test";
const AUTH_SECRET = "test-better-auth-secret-with-enough-length-for-validation";

const SCAN_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "coverage",
  "out",
  ".turbo",
  ".vercel",
]);

const SCAN_EXTENSIONS =
  /\.(ts|tsx|js|jsx|mjs|cjs|json|ya?ml|md|mdx|ps1|psm1|sh|cmd|bat|sql|bicep|toml|txt)$/i;

function scannedFiles(dir: string): string[] {
  const files: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SCAN_SKIP_DIRS.has(entry.name)) {
        files.push(...scannedFiles(fullPath));
      }
      continue;
    }
    if (
      entry.isFile() &&
      (SCAN_EXTENSIONS.test(entry.name) || entry.name.startsWith(".env"))
    ) {
      files.push(fullPath);
    }
  }

  return files;
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/** String literal bodies plus delimiter-separated tokens, with case and trailing punctuation variants. */
function candidateTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const add = (raw: string) => {
    for (const value of [raw, raw.replace(/[.,:;!?]+$/, "")]) {
      if (value.length >= 8 && value.length <= 256) {
        tokens.add(value);
        tokens.add(value.toLowerCase());
      }
    }
  };
  for (const match of text.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\r\n])*)\1/g)) {
    add(match[2]);
  }
  for (const raw of text.split(/[\s"'`=,;:()[\]{}<>|\\]+/)) {
    add(raw);
  }
  return tokens;
}

function embedsForbiddenValue(text: string) {
  for (const token of candidateTokens(text)) {
    if (FORBIDDEN_EMBEDDED_SHA256.has(sha256(token))) {
      return true;
    }
  }
  return false;
}

function captureConsole() {
  const chunks: string[] = [];
  const collect = (...args: unknown[]) => {
    chunks.push(
      args
        .map((value) =>
          typeof value === "string" ? value : JSON.stringify(value),
        )
        .join(" "),
    );
  };
  const log = vi.spyOn(console, "log").mockImplementation(collect);
  const info = vi.spyOn(console, "info").mockImplementation(collect);
  const error = vi.spyOn(console, "error").mockImplementation(collect);
  return {
    text: () => chunks.join("\n"),
    restore: () => {
      log.mockRestore();
      info.mockRestore();
      error.mockRestore();
    },
  };
}

describe("shared development administrator seed credentials", () => {
  it("detects a forbidden value only through its digest, in literals and bare tokens", () => {
    const probe = `probe-${randomUUID()}`;
    FORBIDDEN_EMBEDDED_SHA256.add(sha256(probe));
    try {
      expect(embedsForbiddenValue(`const value = "${probe}";`)).toBe(true);
      expect(embedsForbiddenValue(`EMAIL=${probe}`)).toBe(true);
      expect(embedsForbiddenValue(`Sign in as ${probe.toUpperCase()}.`)).toBe(true);
      expect(embedsForbiddenValue(`  password: '${probe}'`)).toBe(true);
      expect(embedsForbiddenValue(`-Password ${probe}!`)).toBe(true);
      expect(embedsForbiddenValue(`const value = "${probe}-other";`)).toBe(false);
    } finally {
      FORBIDDEN_EMBEDDED_SHA256.delete(sha256(probe));
    }
  });

  it("keeps embedded shared-admin passwords, emails, and auth-secret fallbacks out of the repository", () => {
    const root = process.cwd();
    const files = scannedFiles(root);
    const relative = files.map((file) => path.relative(root, file));
    for (const required of [
      "scripts/seed-demo-accounts.ts",
      "src/lib/seed/dev-staff-admin.ts",
      "src/lib/seed/dev-staff-admin.test.ts",
      ".env.example",
      "package.json",
    ]) {
      expect(relative).toContain(path.normalize(required));
    }
    for (const dir of ["deploy", "docs", "scripts", "src"]) {
      expect(relative.some((file) => file.startsWith(`${dir}${path.sep}`))).toBe(
        true,
      );
    }

    const offenders = files
      .filter((file) => embedsForbiddenValue(readFileSync(file, "utf8")))
      .map((file) => path.relative(root, file));

    expect(offenders).toEqual([]);
  });

  it("fails closed when the explicit staff password or email env is absent", () => {
    expect(() => readDevStaffAdminSeedInput({})).toThrow(
      /QOS_DEV_STAFF_ADMIN_EMAIL/,
    );
    expect(() =>
      readDevStaffAdminSeedInput({
        QOS_DEV_STAFF_ADMIN_EMAIL: SEED_EMAIL,
      }),
    ).toThrow(/QOS_DEV_STAFF_ADMIN_PASSWORD/);
    expect(() =>
      readDevStaffAdminSeedInput({
        QOS_DEV_STAFF_ADMIN_EMAIL: " ",
        QOS_DEV_STAFF_ADMIN_PASSWORD: SEED_PASSWORD,
      }),
    ).toThrow(/QOS_DEV_STAFF_ADMIN_EMAIL/);
    expect(() =>
      readDevStaffAdminSeedInput({
        QOS_DEV_STAFF_ADMIN_EMAIL: SEED_EMAIL,
        QOS_DEV_STAFF_ADMIN_PASSWORD: "   ",
      }),
    ).toThrow(/QOS_DEV_STAFF_ADMIN_PASSWORD/);
  });

  it("fails closed when the staff auth secret is missing instead of using a predictable fallback", () => {
    expect(() => requireExplicitAuthSecret({})).toThrow(
      /STAFF_BETTER_AUTH_SECRET or BETTER_AUTH_SECRET/,
    );
    expect(() =>
      requireExplicitAuthSecret({ BETTER_AUTH_SECRET: "   " }),
    ).toThrow(/STAFF_BETTER_AUTH_SECRET or BETTER_AUTH_SECRET/);
    expect(
      requireExplicitAuthSecret({ BETTER_AUTH_SECRET: AUTH_SECRET }),
    ).toBe(AUTH_SECRET);
  });

  it("preserves leading and trailing whitespace in the seed password and enforces 12-128 characters", () => {
    const padded = "  Padded Seed 2026!  ";
    expect(
      readDevStaffAdminSeedInput({
        QOS_DEV_STAFF_ADMIN_EMAIL: SEED_EMAIL,
        QOS_DEV_STAFF_ADMIN_PASSWORD: padded,
      }).password,
    ).toBe(padded);
    expect(() =>
      readDevStaffAdminSeedInput({
        QOS_DEV_STAFF_ADMIN_EMAIL: SEED_EMAIL,
        QOS_DEV_STAFF_ADMIN_PASSWORD: "Short!2026a",
      }),
    ).toThrow(/12/);
    expect(
      readDevStaffAdminSeedInput({
        QOS_DEV_STAFF_ADMIN_EMAIL: SEED_EMAIL,
        QOS_DEV_STAFF_ADMIN_PASSWORD: "y".repeat(128),
      }).password,
    ).toHaveLength(128);
    expect(() =>
      readDevStaffAdminSeedInput({
        QOS_DEV_STAFF_ADMIN_EMAIL: SEED_EMAIL,
        QOS_DEV_STAFF_ADMIN_PASSWORD: "y".repeat(129),
      }),
    ).toThrow(/128/);
    expect(() =>
      readDevStaffAdminSeedInput({
        QOS_DEV_STAFF_ADMIN_EMAIL: SEED_EMAIL,
        QOS_DEV_STAFF_ADMIN_PASSWORD: " ".repeat(16),
      }),
    ).toThrow(/QOS_DEV_STAFF_ADMIN_PASSWORD/);
  });
});

const integrationDescribe = hasIntegrationDatabase() ? describe : describe.skip;

integrationDescribe("DEV staff administrator seed against disposable PostgreSQL", () => {
  let db: Awaited<ReturnType<typeof resetAndMigrate>>["db"];
  let sqlClient: Awaited<ReturnType<typeof resetAndMigrate>>["sql"];

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl;
    process.env.QOS_ENVIRONMENT = "dev";
    process.env.BETTER_AUTH_SECRET = AUTH_SECRET;
    process.env.BETTER_AUTH_URL = "http://localhost:3000";

    const connection = await resetAndMigrate();
    db = connection.db;
    sqlClient = connection.sql;
    await grantRoleMembership(sqlClient, "qos", "qos_app");
  });

  afterAll(async () => {
    delete process.env.QOS_ENVIRONMENT;
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.BETTER_AUTH_URL;
    await sqlClient.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await sqlClient`TRUNCATE TABLE qos.staff_invitation_locations, qos.staff_access_request_locations, qos.staff_access_requests, qos.business_provisioning_operations, qos.staff_invitations, qos.staff_location_scopes, qos.staff_memberships, qos.staff_identities, qos.staff_auth_verifications, qos.staff_auth_accounts, qos.staff_auth_sessions, qos.staff_auth_users RESTART IDENTITY CASCADE`;
  });

  const seedEnv = {
    QOS_ENVIRONMENT: "dev",
    DATABASE_URL: integrationDatabaseUrl,
    QOS_DEV_STAFF_ADMIN_EMAIL: SEED_EMAIL,
    QOS_DEV_STAFF_ADMIN_PASSWORD: SEED_PASSWORD,
    QOS_DEV_STAFF_ADMIN_NAME: "Shared Fixture Admin",
    BETTER_AUTH_SECRET: AUTH_SECRET,
  };

  function runDemoSeed(env: Record<string, string | undefined>) {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...env,
    };
    for (const key of Object.keys(childEnv)) {
      if (key.startsWith("QOS_DEV_STAFF_ADMIN_") && !(key in env)) {
        delete childEnv[key];
      }
    }
    const result = spawnSync(
      path.join(process.cwd(), "node_modules/.bin/tsx"),
      [path.join(process.cwd(), "scripts/seed-demo-accounts.ts")],
      { cwd: process.cwd(), env: childEnv, encoding: "utf8", timeout: 120_000 },
    );
    return {
      status: result.status,
      output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    };
  }

  async function seededRowCounts() {
    const [row] = await sqlClient<
      { tenants: number; locations: number; storefronts: number; domains: number }[]
    >`
      select
        (select count(*)::int from qos.tenants) as tenants,
        (select count(*)::int from qos.locations) as locations,
        (select count(*)::int from qos.storefronts) as storefronts,
        (select count(*)::int from qos.storefront_domains) as domains`;
    return row;
  }

  async function storedPasswordHash() {
    const [user] = await db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, SEED_EMAIL))
      .limit(1);
    if (!user) {
      return null;
    }
    const [account] = await db
      .select({ password: staffAuthAccounts.password })
      .from(staffAuthAccounts)
      .where(eq(staffAuthAccounts.userId, user.id))
      .limit(1);
    return account?.password ?? null;
  }

  it("refuses to seed a staff password when explicit env input is absent and never logs the secret", async () => {
    const logs = captureConsole();
    try {
      await expect(ensureDevStaffAdmin(db, {})).rejects.toThrow(
        /QOS_DEV_STAFF_ADMIN_EMAIL/,
      );
      await expect(
        ensureDevStaffAdmin(db, {
          QOS_ENVIRONMENT: "dev",
          DATABASE_URL: integrationDatabaseUrl,
          QOS_DEV_STAFF_ADMIN_EMAIL: SEED_EMAIL,
        }),
      ).rejects.toThrow(/QOS_DEV_STAFF_ADMIN_PASSWORD/);
    } finally {
      logs.restore();
    }
    expect(logs.text()).not.toContain(SEED_PASSWORD);
    expect(await storedPasswordHash()).toBeNull();
  });

  it("creates a staff password only from explicit env and never logs the password or hash", async () => {
    const logs = captureConsole();
    try {
      const created = await ensureDevStaffAdmin(db, seedEnv);
      expect(created).toMatchObject({
        email: SEED_EMAIL,
        created: true,
        credentialStatus: "created",
      });
    } finally {
      logs.restore();
    }

    const hash = await storedPasswordHash();
    expect(hash).toBeTruthy();
    expect(hash).not.toBe(SEED_PASSWORD);
    expect(hash).not.toContain(SEED_PASSWORD);
    expect(logs.text()).not.toContain(SEED_PASSWORD);
    expect(logs.text()).not.toContain(hash);
  });

  it("does not restore or overwrite a rotated password with the previous seed value", async () => {
    await ensureDevStaffAdmin(db, seedEnv);
    const beforeRotate = await storedPasswordHash();
    expect(beforeRotate).toBeTruthy();

    await applyStaffPasswordCredential(db, {
      email: SEED_EMAIL,
      action: "rotate",
      newPassword: ROTATED_PASSWORD,
    });
    const rotated = await storedPasswordHash();
    expect(rotated).toBeTruthy();
    expect(rotated).not.toBe(beforeRotate);

    const logs = captureConsole();
    try {
      const rerun = await ensureDevStaffAdmin(db, seedEnv);
      expect(rerun).toMatchObject({
        created: false,
        credentialStatus: "unchanged",
      });
    } finally {
      logs.restore();
    }

    expect(await storedPasswordHash()).toBe(rotated);
    expect(logs.text()).not.toContain(SEED_PASSWORD);
    expect(logs.text()).not.toContain(ROTATED_PASSWORD);
    expect(logs.text()).not.toContain(rotated);
  });

  it("does not re-enable a disabled staff password credential on seed rerun", async () => {
    await ensureDevStaffAdmin(db, seedEnv);
    await applyStaffPasswordCredential(db, {
      email: SEED_EMAIL,
      action: "disable",
    });
    expect(await storedPasswordHash()).toBeNull();

    const logs = captureConsole();
    try {
      await expect(ensureDevStaffAdmin(db, seedEnv)).rejects.toThrow(
        /disabled/,
      );
    } finally {
      logs.restore();
    }

    expect(await storedPasswordHash()).toBeNull();
    expect(logs.text()).not.toContain(SEED_PASSWORD);
  });

  it("fails closed before any tenant, location, storefront, or domain write when QOS_DEV_STAFF_ADMIN_* is missing", async () => {
    await sqlClient`TRUNCATE TABLE qos.tenants RESTART IDENTITY CASCADE`;
    const before = await seededRowCounts();
    expect(before).toEqual({ tenants: 0, locations: 0, storefronts: 0, domains: 0 });

    const baseEnv = {
      DATABASE_URL: integrationDatabaseUrl,
      QOS_ENVIRONMENT: "dev",
      BETTER_AUTH_SECRET: AUTH_SECRET,
      STAFF_BETTER_AUTH_SECRET: AUTH_SECRET,
    };

    const missingEmail = runDemoSeed({
      ...baseEnv,
      QOS_DEV_STAFF_ADMIN_PASSWORD: SEED_PASSWORD,
    });
    expect(missingEmail.status).not.toBe(0);
    expect(missingEmail.output).toMatch(/QOS_DEV_STAFF_ADMIN_EMAIL/);
    expect(missingEmail.output).not.toContain(SEED_PASSWORD);
    expect(await seededRowCounts()).toEqual(before);

    const missingPassword = runDemoSeed({
      ...baseEnv,
      QOS_DEV_STAFF_ADMIN_EMAIL: SEED_EMAIL,
    });
    expect(missingPassword.status).not.toBe(0);
    expect(missingPassword.output).toMatch(/QOS_DEV_STAFF_ADMIN_PASSWORD/);
    expect(await seededRowCounts()).toEqual(before);
    expect(await storedPasswordHash()).toBeNull();
  }, 240_000);

  it("rolls back the staff user when the credential insert fails so a rerun can create it", async () => {
    await sqlClient.unsafe(`
      create or replace function qos.test_reject_staff_credential() returns trigger
      language plpgsql as $$ begin raise exception 'credential insert rejected for test'; end $$;
      create trigger test_reject_staff_credential before insert on qos.staff_auth_accounts
      for each row execute function qos.test_reject_staff_credential();
    `);
    try {
      await expect(ensureDevStaffAdmin(db, seedEnv)).rejects.toThrow();
    } finally {
      await sqlClient.unsafe(`
        drop trigger if exists test_reject_staff_credential on qos.staff_auth_accounts;
        drop function if exists qos.test_reject_staff_credential();
      `);
    }

    const users = await db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, SEED_EMAIL));
    expect(users).toEqual([]);

    const created = await ensureDevStaffAdmin(db, seedEnv);
    expect(created).toMatchObject({ created: true, credentialStatus: "created" });
    expect(await storedPasswordHash()).toBeTruthy();
  });

  it("distinguishes a user without any credential row from a disabled credential", async () => {
    await db.insert(staffAuthUsers).values({
      id: randomUUID(),
      name: "Credential-less Fixture",
      email: SEED_EMAIL,
      emailVerified: false,
    });

    const failure = ensureDevStaffAdmin(db, seedEnv);
    await expect(failure).rejects.toThrow(/no staff password credential/i);
    await expect(ensureDevStaffAdmin(db, seedEnv)).rejects.not.toThrow(
      /disabled/,
    );
    expect(await storedPasswordHash()).toBeNull();
  });

  it("stores the seed password exactly as provided, including surrounding whitespace", async () => {
    const padded = "  Padded Seed 2026!  ";
    await ensureDevStaffAdmin(db, {
      ...seedEnv,
      QOS_DEV_STAFF_ADMIN_PASSWORD: padded,
    });
    const hash = await storedPasswordHash();
    expect(hash).toBeTruthy();
    expect(await verifyPassword({ hash: hash!, password: padded })).toBe(true);
    expect(await verifyPassword({ hash: hash!, password: padded.trim() })).toBe(
      false,
    );
  });
});
