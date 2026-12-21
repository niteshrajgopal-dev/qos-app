import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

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

const FORBIDDEN_EMBEDDED = [
  "DemoStaff123!",
  "staff.demo@qosapp.com",
  "local-dev-better-auth-secret-with-length",
];

const SEED_EMAIL = "staff.shared@example.test";
const SEED_PASSWORD = "SharedAdmin!2026-test";
const ROTATED_PASSWORD = "RotatedAdmin!2026-test";
const AUTH_SECRET = "test-better-auth-secret-with-enough-length-for-validation";

function sourceFiles(dir: string): string[] {
  const entries = readdirSync(dir);
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      if (entry === "node_modules" || entry === ".next" || entry === "dist") {
        continue;
      }
      files.push(...sourceFiles(fullPath));
      continue;
    }

    if (/\.(ts|tsx|js|mjs)$/.test(entry) && !entry.endsWith(".test.ts")) {
      files.push(fullPath);
    }
  }

  return files;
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
  it("keeps embedded shared-admin passwords, emails, and auth-secret fallbacks out of setup and seed logic", () => {
    const roots = ["scripts", "src"].map((dir) =>
      path.join(process.cwd(), dir),
    );
    const offenders: string[] = [];

    for (const root of roots) {
      for (const file of sourceFiles(root)) {
        const relative = path.normalize(path.relative(process.cwd(), file));
        const source = readFileSync(file, "utf8");
        if (FORBIDDEN_EMBEDDED.some((token) => source.includes(token))) {
          offenders.push(relative);
        }
      }
    }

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

  it("does not print a staff password in the demo seed script", () => {
    const source = readFileSync(
      path.join(process.cwd(), "scripts/seed-demo-accounts.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/password:\s*STAFF_PASSWORD/);
    expect(source).not.toMatch(/password:\s*CUSTOMER_PASSWORD/);
    expect(source).not.toMatch(/local-dev-better-auth-secret/);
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
});
