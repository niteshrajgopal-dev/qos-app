import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GET as memberships } from "@/app/api/staff/me/memberships/route";
import { POST as staffAuthPost } from "@/app/api/staff-auth/[...all]/route";
import {
  staffAuthAccounts,
  staffAuthSessions,
  staffAuthUsers,
  staffIdentities,
  staffLocationScopes,
  staffMemberships,
  tenantAuditEvents,
} from "@/db/schema";
import {
  grantRoleMembership,
  hasIntegrationDatabase,
  integrationDatabaseUrl,
  resetAndMigrate,
  runAsRole,
} from "@/db/test-utils";
import {
  requireActiveStaffMembership,
  requireAdministratorMembership,
} from "@/lib/staff/auth";
import { getStaffAuth } from "@/lib/staff/auth-server";
import {
  applyStaffPasswordCredential,
  parseStaffPasswordCredentialArgs,
  readRotationPassword,
} from "@/lib/staff/staff-password-credential";
import {
  flowerTenantFixture,
  quotesTenantFixture,
} from "@/lib/tenant/fixtures";
import { createTenantHierarchy } from "@/lib/tenant/repository";
import { withTenantContext } from "@/lib/tenant/context";

const AUTH_SECRET = "test-better-auth-secret-with-enough-length-for-validation";
const PASSWORD_EMAIL = "staff.shared@example.test";
const PASSWORD_VALUE = "SharedAdmin!2026-test";
const ROTATED_VALUE = "RotatedAdmin!2026-test";
const ENTRA_EMAIL = "staff.entra@example.test";
const FLOWERS_EMAIL = "staff.flowers@example.test";
const FLOWERS_PASSWORD = "FlowersAdmin!2026-test";

function extractStaffSessionCookie(setCookieHeader: string | null) {
  if (!setCookieHeader) {
    return "";
  }
  const match = setCookieHeader.match(/qos-staff\.session_token=([^;]+)/);
  return match ? `qos-staff.session_token=${match[1]}` : "";
}

function sessionTokenFromCookie(cookie: string) {
  return cookie.replace(/^qos-staff\.session_token=/, "");
}

describe("staff password credential operator args", () => {
  it("requires a confirmed host, target email, and rotate or disable action", () => {
    expect(() => parseStaffPasswordCredentialArgs([])).toThrow(
      /database-host/,
    );
    expect(() =>
      parseStaffPasswordCredentialArgs(["--database-host", "db.example"]),
    ).toThrow(/email/);
    expect(() =>
      parseStaffPasswordCredentialArgs([
        "--database-host",
        "db.example",
        "--email",
        PASSWORD_EMAIL,
      ]),
    ).toThrow(/action/);
    expect(() =>
      parseStaffPasswordCredentialArgs([
        "--database-host",
        "db.example",
        "--email",
        PASSWORD_EMAIL,
        "--action",
        "unlock",
      ]),
    ).toThrow(/rotate or disable/);
  });

  it("never accepts a password flag on the command line", () => {
    expect(() =>
      parseStaffPasswordCredentialArgs([
        "--database-host",
        "db.example",
        "--email",
        PASSWORD_EMAIL,
        "--action",
        "rotate",
        "--password",
        ROTATED_VALUE,
      ]),
    ).toThrow(/unknown option '--password'/i);
  });

  it("reads the rotation password only from the explicit env var and fails closed when absent", () => {
    expect(() => readRotationPassword({})).toThrow(
      /QOS_STAFF_PASSWORD_ROTATION/,
    );
    expect(() =>
      readRotationPassword({ QOS_STAFF_PASSWORD_ROTATION: "  " }),
    ).toThrow(/QOS_STAFF_PASSWORD_ROTATION/);
    expect(
      readRotationPassword({ QOS_STAFF_PASSWORD_ROTATION: ROTATED_VALUE }),
    ).toBe(ROTATED_VALUE);
  });

  it("exposes a host-confirmed CLI that does not read .env or echo secrets", () => {
    const root = process.cwd();
    const pkg = JSON.parse(
      readFileSync(path.join(root, "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts["staff:rotate-password-credential"]).toBe(
      "tsx scripts/rotate-staff-password-credential.ts",
    );
    const script = readFileSync(
      path.join(root, "scripts/rotate-staff-password-credential.ts"),
      "utf8",
    );
    expect(script).toContain("assertConfirmedDatabaseHost");
    expect(script).toContain("set local role qos_app");
    expect(script).not.toMatch(/loadEnvFile|dotenv/);
    expect(script).not.toMatch(/--password/);
    expect(script).toContain("QOS_STAFF_PASSWORD_ROTATION");
  });
});

const integrationDescribe = hasIntegrationDatabase() ? describe : describe.skip;

integrationDescribe("staff password credential rotation against disposable PostgreSQL", () => {
  let db: Awaited<ReturnType<typeof resetAndMigrate>>["db"];
  let sqlClient: Awaited<ReturnType<typeof resetAndMigrate>>["sql"];

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl;
    process.env.BETTER_AUTH_SECRET = AUTH_SECRET;
    process.env.BETTER_AUTH_URL = "http://localhost:3000";

    const connection = await resetAndMigrate();
    db = connection.db;
    sqlClient = connection.sql;
    await grantRoleMembership(sqlClient, "qos", "qos_app");
  });

  afterAll(async () => {
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.BETTER_AUTH_URL;
    await sqlClient.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await sqlClient`TRUNCATE TABLE qos.tenant_audit_events, qos.staff_invitation_locations, qos.staff_access_request_locations, qos.staff_access_requests, qos.business_provisioning_operations, qos.staff_invitations, qos.staff_location_scopes, qos.staff_memberships, qos.staff_identities, qos.staff_auth_verifications, qos.staff_auth_accounts, qos.staff_auth_sessions, qos.staff_auth_users, qos.locations, qos.brands, qos.organizations, qos.tenants RESTART IDENTITY CASCADE`;
  });

  async function registerStaff(email: string, password: string, name: string) {
    const auth = getStaffAuth();
    await auth.api.signUpEmail({
      body: { email, password, name },
    });
    await db
      .update(staffAuthUsers)
      .set({ emailVerified: true })
      .where(eq(staffAuthUsers.email, email));
  }

  async function signInStaff(email: string, password: string) {
    const auth = getStaffAuth();
    const response = await auth.api.signInEmail({
      body: { email, password, rememberMe: true },
      asResponse: true,
    });
    const cookie = extractStaffSessionCookie(
      response.headers.get("set-cookie"),
    );
    return { response, cookie };
  }

  async function membershipRequest(cookie: string) {
    return memberships(
      new Request("http://localhost/api/staff/me/memberships", {
        headers: { Cookie: cookie },
      }),
    );
  }

  async function signInViaRoute(email: string, password: string) {
    return staffAuthPost(
      new Request("http://localhost/api/staff-auth/sign-in/email", {
        method: "POST",
        headers: {
          origin: "http://localhost:3000",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email, password, rememberMe: true }),
      }),
    );
  }

  async function seedMembership(input: {
    tenantId: string;
    subject: string;
    email: string;
    role: "administrator" | "user";
    locationId?: string;
  }) {
    const identity = (
      await db
        .insert(staffIdentities)
        .values({
          providerSubject: input.subject,
          email: input.email,
        })
        .returning()
    )[0];
    const membership = (
      await db
        .insert(staffMemberships)
        .values({
          tenantId: input.tenantId,
          staffIdentityId: identity.id,
          role: input.role,
        })
        .returning()
    )[0];
    if (input.locationId) {
      await db.insert(staffLocationScopes).values({
        tenantId: input.tenantId,
        staffMembershipId: membership.id,
        locationId: input.locationId,
      });
    }
    return { identity, membership };
  }

  it("rotates a staff password, invalidates existing sessions, and rejects the old password and session with 401 no-store", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const first = await signInStaff(PASSWORD_EMAIL, PASSWORD_VALUE);
    const second = await signInStaff(PASSWORD_EMAIL, PASSWORD_VALUE);
    expect((await membershipRequest(first.cookie)).status).toBe(200);
    expect((await membershipRequest(second.cookie)).status).toBe(200);

    const [user] = await db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, PASSWORD_EMAIL))
      .limit(1);
    const [before] = await db
      .select({ password: staffAuthAccounts.password })
      .from(staffAuthAccounts)
      .where(eq(staffAuthAccounts.userId, user.id))
      .limit(1);

    const result = await applyStaffPasswordCredential(db, {
      email: PASSWORD_EMAIL,
      action: "rotate",
      newPassword: ROTATED_VALUE,
    });
    expect(result.action).toBe("rotate");
    expect(result.credentialStatus).toBe("rotated");
    expect(result.sessionsInvalidated).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(result)).not.toContain(PASSWORD_VALUE);
    expect(JSON.stringify(result)).not.toContain(ROTATED_VALUE);
    expect(JSON.stringify(result)).not.toContain(before.password);
    expect(JSON.stringify(result)).not.toContain(
      sessionTokenFromCookie(first.cookie),
    );

    const stale = await membershipRequest(first.cookie);
    expect(stale.status).toBe(401);
    expect(stale.headers.get("cache-control")).toBe("private, no-store");
    expect((await membershipRequest(second.cookie)).status).toBe(401);

    const oldPassword = await signInViaRoute(PASSWORD_EMAIL, PASSWORD_VALUE);
    expect(oldPassword.status).toBe(401);
    expect(oldPassword.headers.get("cache-control")).toBe("private, no-store");

    const fresh = await signInStaff(PASSWORD_EMAIL, ROTATED_VALUE);
    expect((await membershipRequest(fresh.cookie)).status).toBe(200);
  });

  it("disables a staff password credential, invalidates sessions, and rejects the old password", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const session = await signInStaff(PASSWORD_EMAIL, PASSWORD_VALUE);
    expect((await membershipRequest(session.cookie)).status).toBe(200);

    const result = await applyStaffPasswordCredential(db, {
      email: PASSWORD_EMAIL,
      action: "disable",
    });
    expect(result.credentialStatus).toBe("disabled");
    expect(result.sessionsInvalidated).toBeGreaterThanOrEqual(1);

    const [user] = await db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, PASSWORD_EMAIL))
      .limit(1);
    const [account] = await db
      .select({ password: staffAuthAccounts.password })
      .from(staffAuthAccounts)
      .where(
        and(
          eq(staffAuthAccounts.userId, user.id),
          eq(staffAuthAccounts.providerId, "credential"),
        ),
      )
      .limit(1);
    expect(account?.password ?? null).toBeNull();

    const stale = await membershipRequest(session.cookie);
    expect(stale.status).toBe(401);
    expect(stale.headers.get("cache-control")).toBe("private, no-store");

    const oldPassword = await signInViaRoute(PASSWORD_EMAIL, PASSWORD_VALUE);
    expect(oldPassword.status).toBe(401);
    expect(oldPassword.headers.get("cache-control")).toBe("private, no-store");
    expect(JSON.stringify(result)).not.toContain(PASSWORD_VALUE);
  });

  it("leaves Microsoft Entra administrators untouched and still denies cross-tenant actions", async () => {
    const quotes = await createTenantHierarchy(db, quotesTenantFixture());
    const flowers = await createTenantHierarchy(db, flowerTenantFixture());

    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const [passwordUser] = await db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, PASSWORD_EMAIL))
      .limit(1);
    await seedMembership({
      tenantId: quotes.tenant.id,
      subject: passwordUser.id,
      email: PASSWORD_EMAIL,
      role: "administrator",
      locationId: quotes.location.id,
    });

    const entraSubject = randomUUID();
    await sqlClient`insert into qos.staff_auth_users (id, name, email, email_verified)
      values (${entraSubject}, 'Entra Fixture', ${ENTRA_EMAIL}, false)`;
    await sqlClient`insert into qos.staff_auth_accounts (id, user_id, account_id, provider_id, password)
      values (${randomUUID()}, ${entraSubject}, ${"entra:" + entraSubject}, 'microsoft', null)`;
    const entraSessionToken = `entra-session-${randomUUID()}`;
    await sqlClient`insert into qos.staff_auth_sessions (id, user_id, token, expires_at)
      values (${randomUUID()}, ${entraSubject}, ${entraSessionToken}, now() + interval '1 day')`;
    await seedMembership({
      tenantId: quotes.tenant.id,
      subject: entraSubject,
      email: ENTRA_EMAIL,
      role: "administrator",
      locationId: quotes.location.id,
    });

    await registerStaff(FLOWERS_EMAIL, FLOWERS_PASSWORD, "Flowers Fixture");
    const [flowersUser] = await db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, FLOWERS_EMAIL))
      .limit(1);
    await seedMembership({
      tenantId: flowers.tenant.id,
      subject: flowersUser.id,
      email: FLOWERS_EMAIL,
      role: "administrator",
      locationId: flowers.location.id,
    });

    await expect(
      applyStaffPasswordCredential(db, {
        email: ENTRA_EMAIL,
        action: "disable",
      }),
    ).rejects.toThrow(/Microsoft|Entra|SSO/);

    const entraAccount = await db
      .select({
        providerId: staffAuthAccounts.providerId,
        password: staffAuthAccounts.password,
      })
      .from(staffAuthAccounts)
      .where(eq(staffAuthAccounts.userId, entraSubject));
    expect(entraAccount).toEqual([
      expect.objectContaining({ providerId: "microsoft", password: null }),
    ]);
    const entraSessions = await db
      .select({ token: staffAuthSessions.token })
      .from(staffAuthSessions)
      .where(eq(staffAuthSessions.userId, entraSubject));
    expect(entraSessions.map((row) => row.token)).toEqual([entraSessionToken]);

    await applyStaffPasswordCredential(db, {
      email: PASSWORD_EMAIL,
      action: "rotate",
      newPassword: ROTATED_VALUE,
    });

    await requireAdministratorMembership(db, quotes.tenant.id, entraSubject);
    await requireActiveStaffMembership(db, flowers.tenant.id, flowersUser.id);
    await expect(
      requireActiveStaffMembership(db, flowers.tenant.id, entraSubject),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      requireActiveStaffMembership(db, quotes.tenant.id, flowersUser.id),
    ).rejects.toMatchObject({ statusCode: 403 });

    const flowersSession = await signInStaff(FLOWERS_EMAIL, FLOWERS_PASSWORD);
    expect((await membershipRequest(flowersSession.cookie)).status).toBe(200);
  });

  it("returns redacted grants and activity without secrets, hashes, or session tokens", async () => {
    const quotes = await createTenantHierarchy(db, quotesTenantFixture());
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const session = await signInStaff(PASSWORD_EMAIL, PASSWORD_VALUE);
    const [user] = await db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, PASSWORD_EMAIL))
      .limit(1);
    await seedMembership({
      tenantId: quotes.tenant.id,
      subject: user.id,
      email: PASSWORD_EMAIL,
      role: "administrator",
      locationId: quotes.location.id,
    });

    await withTenantContext(db, quotes.tenant.id, async (tx) => {
      await tx.insert(tenantAuditEvents).values({
        tenantId: quotes.tenant.id,
        actorSubject: user.id,
        actorClass: "staff_administrator",
        action: "staff.refund.request",
        entityType: "payment_refund",
        entityPublicId: "rfd_fixture_1",
        correlationId: randomUUID(),
        changeSummary: {
          password: PASSWORD_VALUE,
          sessionToken: sessionTokenFromCookie(session.cookie),
          amountMinor: 1500,
        },
      });
    });

    const [storedHash] = await db
      .select({ password: staffAuthAccounts.password })
      .from(staffAuthAccounts)
      .where(eq(staffAuthAccounts.userId, user.id))
      .limit(1);

    const report = await runAsRole(sqlClient, "qos_app", () =>
      applyStaffPasswordCredential(db, {
        email: PASSWORD_EMAIL,
        action: "disable",
        audit: true,
      }),
    );

    const serialized = JSON.stringify(report);
    expect(report.grants).toEqual([
      expect.objectContaining({
        tenantPublicId: quotes.tenant.publicId,
        role: "administrator",
        branches: [expect.objectContaining({ publicId: quotes.location.publicId })],
      }),
    ]);
    expect(report.adminActivity?.length).toBeGreaterThanOrEqual(1);
    expect(serialized).not.toContain(PASSWORD_EMAIL);
    expect(serialized).not.toContain(PASSWORD_VALUE);
    expect(serialized).not.toContain(storedHash.password);
    expect(serialized).not.toContain(sessionTokenFromCookie(session.cookie));
    expect(serialized).not.toMatch(/qos-staff\.session_token=/);
    expect(serialized).toMatch(/\[redacted\]/);
  });
});
