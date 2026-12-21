import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { makeSignature } from "better-auth/crypto";
import { toNextJsHandler } from "better-auth/next-js";
import { and, eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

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
import { withStaffPrivateCache } from "@/lib/staff/session";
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
const PADDED_VALUE = "  Padded Rotation 2026!  ";
const GOOGLE_CLIENT_ID = "staff-google-client.test";
const GOOGLE_ISSUER = "https://accounts.google.com";
const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";

const ROOT = process.cwd();
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const ROTATE_SCRIPT = path.join(ROOT, "scripts/rotate-staff-password-credential.ts");

function runRotateCli(
  args: string[],
  env: Record<string, string | undefined>,
  input?: string,
) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.QOS_STAFF_PASSWORD_ROTATION;
  const result = spawnSync(TSX, [ROTATE_SCRIPT, ...args], {
    cwd: ROOT,
    env: { ...childEnv, ...env },
    input: input ?? "",
    encoding: "utf8",
    timeout: 60_000,
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    stdout: result.stdout ?? "",
  };
}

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

  it("preserves leading and trailing whitespace and enforces a 12-128 character rotation password", () => {
    expect(
      readRotationPassword({ QOS_STAFF_PASSWORD_ROTATION: PADDED_VALUE }),
    ).toBe(PADDED_VALUE);
    expect(() =>
      readRotationPassword({ QOS_STAFF_PASSWORD_ROTATION: "Short!2026a" }),
    ).toThrow(/12/);
    expect(
      readRotationPassword({ QOS_STAFF_PASSWORD_ROTATION: "x".repeat(12) }),
    ).toHaveLength(12);
    expect(
      readRotationPassword({ QOS_STAFF_PASSWORD_ROTATION: "x".repeat(128) }),
    ).toHaveLength(128);
    expect(() =>
      readRotationPassword({ QOS_STAFF_PASSWORD_ROTATION: "x".repeat(129) }),
    ).toThrow(/128/);
    expect(() =>
      readRotationPassword({ QOS_STAFF_PASSWORD_ROTATION: " ".repeat(16) }),
    ).toThrow(/QOS_STAFF_PASSWORD_ROTATION/);
  });

  it("never echoes a bare password argument in CLI error output", () => {
    const bare = `BareArgSecret-${randomUUID()}`;
    const result = runRotateCli(
      [
        "--database-host",
        "127.0.0.1",
        "--email",
        PASSWORD_EMAIL,
        "--action",
        "rotate",
        bare,
      ],
      { DATABASE_URL: "postgresql://operator@127.0.0.1:1/qos_cli_probe" },
    );
    expect(result.status).toBe(1);
    expect(result.output).not.toContain(bare);
    expect(result.output).toMatch(/refused/i);

    const inline = runRotateCli(
      [
        "--database-host",
        "127.0.0.1",
        "--email",
        PASSWORD_EMAIL,
        `--action=${bare}`,
      ],
      { DATABASE_URL: "postgresql://operator@127.0.0.1:1/qos_cli_probe" },
    );
    expect(inline.status).toBe(1);
    expect(inline.output).not.toContain(bare);
  });

  it("does not print raw database errors from the CLI", () => {
    const database = `qos_cli_missing_${randomUUID().slice(0, 8)}`;
    const result = runRotateCli(
      [
        "--database-host",
        "127.0.0.1",
        "--email",
        PASSWORD_EMAIL,
        "--action",
        "rotate",
      ],
      {
        DATABASE_URL: `postgresql://operator@127.0.0.1:1/${database}`,
        QOS_STAFF_PASSWORD_ROTATION: ROTATED_VALUE,
      },
    );
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/refused/i);
    expect(result.output).not.toContain(database);
    expect(result.output).not.toMatch(/ECONNREFUSED|127\.0\.0\.1:1/);
    expect(result.output).not.toContain(ROTATED_VALUE);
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
    expect(script).not.toMatch(/loadEnvFile|dotenv/);
    expect(script).not.toMatch(/--password/);
    expect(script).toContain("QOS_STAFF_PASSWORD_ROTATION");
  });
});

describe("staff private cache headers", () => {
  it("appends Cookie to an existing Vary header instead of overwriting it", () => {
    const headers = new Headers({ Vary: "Origin, Accept-Encoding" });
    headers.append("Set-Cookie", "a=1; Path=/");
    headers.append("Set-Cookie", "b=2; Path=/");
    const wrapped = withStaffPrivateCache(
      new Response("{}", { status: 200, headers }),
    );
    expect(wrapped.headers.get("cache-control")).toBe("private, no-store");
    expect(wrapped.headers.get("vary")).toBe("Origin, Accept-Encoding, Cookie");
    expect(wrapped.headers.getSetCookie()).toEqual([
      "a=1; Path=/",
      "b=2; Path=/",
    ]);
  });

  it("does not duplicate Cookie when Vary already lists it", () => {
    const wrapped = withStaffPrivateCache(
      new Response(null, { status: 401, headers: { Vary: "origin, cookie" } }),
    );
    expect(wrapped.headers.get("vary")).toBe("origin, cookie");
    expect(
      withStaffPrivateCache(new Response(null, { status: 204 })).headers.get(
        "vary",
      ),
    ).toBe("Cookie");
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
    // Social sign-in stays enabled outside Entra-restricted mode. Configure
    // Google so the disable path is exercised against implicit linking.
    process.env.STAFF_GOOGLE_CLIENT_ID = GOOGLE_CLIENT_ID;
    process.env.STAFF_GOOGLE_CLIENT_SECRET = "staff-google-client-secret-test";

    const connection = await resetAndMigrate();
    db = connection.db;
    sqlClient = connection.sql;
    await grantRoleMembership(sqlClient, "qos", "qos_app");

    googleSigning = await generateKeyPair("RS256");
    const jwk = {
      ...(await exportJWK(googleSigning.publicKey)),
      kid: "staff-google-test",
      alg: "RS256",
      use: "sig",
    };
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new Request(input, init).url;
        if (url === GOOGLE_CERTS_URL) {
          return Response.json({ keys: [jwk] });
        }
        return originalFetch(input, init);
      },
    );
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.BETTER_AUTH_URL;
    delete process.env.STAFF_GOOGLE_CLIENT_ID;
    delete process.env.STAFF_GOOGLE_CLIENT_SECRET;
    await sqlClient.end({ timeout: 5 });
  });

  let googleSigning: Awaited<ReturnType<typeof generateKeyPair>>;

  async function googleIdToken(email: string, subject: string) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: GOOGLE_ISSUER,
      aud: GOOGLE_CLIENT_ID,
      sub: subject,
      email,
      email_verified: true,
      name: "Social Fixture",
      iat: now,
      exp: now + 300,
    })
      .setProtectedHeader({ alg: "RS256", kid: "staff-google-test" })
      .sign(googleSigning.privateKey);
  }

  async function signInWithGoogle(email: string, subject: string) {
    const auth = getStaffAuth();
    const token = await googleIdToken(email, subject);
    try {
      const response = (await auth.api.signInSocial({
        body: { provider: "google", idToken: { token } },
        headers: new Headers({ origin: "http://localhost:3000" }),
        asResponse: true,
      })) as Response;
      return {
        status: response.status,
        cookie: extractStaffSessionCookie(response.headers.get("set-cookie")),
      };
    } catch (error) {
      const status =
        (error as { statusCode?: number }).statusCode ??
        (error as { status?: number }).status ??
        500;
      return { status: typeof status === "number" ? status : 401, cookie: "" };
    }
  }

  async function userIdFor(email: string) {
    const [user] = await db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, email))
      .limit(1);
    return user.id;
  }

  async function signedSessionCookie(token: string) {
    const context = await getStaffAuth().$context;
    const signature = await makeSignature(token, context.secret);
    return `qos-staff.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
  }

  async function sessionCount(userId: string) {
    const rows = await db
      .select({ id: staffAuthSessions.id })
      .from(staffAuthSessions)
      .where(eq(staffAuthSessions.userId, userId));
    return rows.length;
  }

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

  it("runs the helper as qos_app so a revoked qos_app privilege is denied even from a superuser connection", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const [owner] = await sqlClient<{ user: string; superuser: boolean }[]>`
      select current_user as "user", rolsuper as superuser
      from pg_roles where rolname = current_user`;
    expect(owner.user).not.toBe("qos_app");

    const userId = await userIdFor(PASSWORD_EMAIL);
    const [before] = await db
      .select({ password: staffAuthAccounts.password })
      .from(staffAuthAccounts)
      .where(eq(staffAuthAccounts.userId, userId));

    await sqlClient`revoke update on qos.staff_auth_accounts from qos_app`;
    try {
      const denied = await applyStaffPasswordCredential(db, {
        email: PASSWORD_EMAIL,
        action: "rotate",
        newPassword: ROTATED_VALUE,
      }).then(
        () => null,
        (error: Error & { cause?: { message?: string } }) => error,
      );
      expect(denied?.cause?.message ?? denied?.message).toMatch(
        /permission denied for table staff_auth_accounts/i,
      );
    } finally {
      await sqlClient`grant update on qos.staff_auth_accounts to qos_app`;
    }

    const [after] = await db
      .select({ password: staffAuthAccounts.password })
      .from(staffAuthAccounts)
      .where(eq(staffAuthAccounts.userId, userId));
    expect(after.password).toBe(before.password);
    expect((await signInStaff(PASSWORD_EMAIL, PASSWORD_VALUE)).response.status).toBe(200);
  });

  it("blocks sign-in through an already linked social provider after disable", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const subject = `google-${randomUUID()}`;
    const linked = await signInWithGoogle(PASSWORD_EMAIL, subject);
    expect(linked.status).toBe(200);
    expect((await membershipRequest(linked.cookie)).status).toBe(200);

    const userId = await userIdFor(PASSWORD_EMAIL);
    const providers = await db
      .select({ providerId: staffAuthAccounts.providerId })
      .from(staffAuthAccounts)
      .where(eq(staffAuthAccounts.userId, userId));
    expect(providers.map((row) => row.providerId).sort()).toEqual([
      "credential",
      "google",
    ]);

    const result = await applyStaffPasswordCredential(db, {
      email: PASSWORD_EMAIL,
      action: "disable",
    });
    expect(result.credentialStatus).toBe("disabled");
    expect(result).toMatchObject({ linkedProviders: ["google"] });
    expect((await membershipRequest(linked.cookie)).status).toBe(401);

    const after = await signInWithGoogle(PASSWORD_EMAIL, subject);
    expect(after.status).not.toBe(200);
    expect(after.cookie).toBe("");
    expect(await sessionCount(userId)).toBe(0);
  });

  it("blocks implicit social account linking to a disabled staff account", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    await applyStaffPasswordCredential(db, {
      email: PASSWORD_EMAIL,
      action: "disable",
    });

    const attempt = await signInWithGoogle(
      PASSWORD_EMAIL,
      `google-${randomUUID()}`,
    );
    expect(attempt.status).not.toBe(200);
    expect(attempt.cookie).toBe("");

    const userId = await userIdFor(PASSWORD_EMAIL);
    const providers = await db
      .select({ providerId: staffAuthAccounts.providerId })
      .from(staffAuthAccounts)
      .where(eq(staffAuthAccounts.userId, userId));
    expect(providers.map((row) => row.providerId)).toEqual(["credential"]);
    expect(await sessionCount(userId)).toBe(0);
  });

  it("rejects any session for a disabled staff account even if the email is re-verified", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    await applyStaffPasswordCredential(db, {
      email: PASSWORD_EMAIL,
      action: "disable",
    });
    const userId = await userIdFor(PASSWORD_EMAIL);
    const [user] = await db
      .select({ emailVerified: staffAuthUsers.emailVerified })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.id, userId));
    expect(user.emailVerified).toBe(false);

    const auth = getStaffAuth();
    const context = await auth.$context;
    expect(await context.internalAdapter.createSession(userId)).toBeNull();

    // Simulate a provider re-verifying the email and a session that slipped in.
    await db
      .update(staffAuthUsers)
      .set({ emailVerified: true })
      .where(eq(staffAuthUsers.id, userId));
    const token = `slipped-${randomUUID()}`;
    await sqlClient`insert into qos.staff_auth_sessions (id, user_id, token, expires_at)
      values (${randomUUID()}, ${userId}, ${token}, now() + interval '1 day')`;
    const signedCookie = await signedSessionCookie(token);
    const response = await membershipRequest(signedCookie);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("disables a password account that also has a linked non-approved Microsoft login", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const userId = await userIdFor(PASSWORD_EMAIL);
    const microsoftAccountId = randomUUID();
    await sqlClient`insert into qos.staff_auth_accounts (id, user_id, account_id, provider_id, password)
      values (${randomUUID()}, ${userId}, ${microsoftAccountId}, 'microsoft', null)`;
    const session = await signInStaff(PASSWORD_EMAIL, PASSWORD_VALUE);
    expect((await membershipRequest(session.cookie)).status).toBe(200);

    const result = await applyStaffPasswordCredential(db, {
      email: PASSWORD_EMAIL,
      action: "disable",
    });
    expect(result.credentialStatus).toBe("disabled");
    expect(result.sessionsInvalidated).toBeGreaterThanOrEqual(1);
    expect(result).toMatchObject({ linkedProviders: ["microsoft"] });
    expect(JSON.stringify(result)).not.toContain(microsoftAccountId);
    expect((await membershipRequest(session.cookie)).status).toBe(401);
    expect(await sessionCount(userId)).toBe(0);

    const context = await getStaffAuth().$context;
    expect(await context.internalAdapter.createSession(userId)).toBeNull();
    expect(await sessionCount(userId)).toBe(0);
  });

  it("refuses to modify a password account bound to the approved Microsoft Entra identity", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const userId = await userIdFor(PASSWORD_EMAIL);
    await sqlClient`insert into qos.staff_auth_accounts (id, user_id, account_id, provider_id, password)
      values (${randomUUID()}, ${userId}, ${"entra:" + randomUUID()}, 'microsoft', null)`;
    const session = await signInStaff(PASSWORD_EMAIL, PASSWORD_VALUE);
    const [before] = await db
      .select({ password: staffAuthAccounts.password })
      .from(staffAuthAccounts)
      .where(
        and(
          eq(staffAuthAccounts.userId, userId),
          eq(staffAuthAccounts.providerId, "credential"),
        ),
      );

    await expect(
      applyStaffPasswordCredential(db, {
        email: PASSWORD_EMAIL,
        action: "disable",
      }),
    ).rejects.toThrow(/Entra/);

    const [after] = await db
      .select({ password: staffAuthAccounts.password })
      .from(staffAuthAccounts)
      .where(
        and(
          eq(staffAuthAccounts.userId, userId),
          eq(staffAuthAccounts.providerId, "credential"),
        ),
      );
    expect(after.password).toBe(before.password);
    expect((await membershipRequest(session.cookie)).status).toBe(200);
  });

  it("does not let an in-flight sign-in that verified the old password outlive a rotation", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const userId = await userIdFor(PASSWORD_EMAIL);
    const context = await getStaffAuth().$context;
    const originalVerify = context.password.verify;
    context.password.verify = async (input) => {
      const verified = await originalVerify(input);
      context.password.verify = originalVerify;
      // The rotation commits after the old hash was verified but before the
      // sign-in writes its session row.
      await applyStaffPasswordCredential(db, {
        email: PASSWORD_EMAIL,
        action: "rotate",
        newPassword: ROTATED_VALUE,
      });
      return verified;
    };
    try {
      const racing = await signInViaRoute(PASSWORD_EMAIL, PASSWORD_VALUE);
      expect(racing.status).not.toBe(200);
    } finally {
      context.password.verify = originalVerify;
    }
    expect(await sessionCount(userId)).toBe(0);

    const fresh = await signInStaff(PASSWORD_EMAIL, ROTATED_VALUE);
    expect(fresh.response.status).toBe(200);
    expect(await sessionCount(userId)).toBe(1);
  });

  it("does not let an in-flight sign-in outlive a disable", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const userId = await userIdFor(PASSWORD_EMAIL);
    const context = await getStaffAuth().$context;
    const originalVerify = context.password.verify;
    context.password.verify = async (input) => {
      const verified = await originalVerify(input);
      context.password.verify = originalVerify;
      await applyStaffPasswordCredential(db, {
        email: PASSWORD_EMAIL,
        action: "disable",
      });
      return verified;
    };
    try {
      const racing = await signInViaRoute(PASSWORD_EMAIL, PASSWORD_VALUE);
      expect(racing.status).not.toBe(200);
    } finally {
      context.password.verify = originalVerify;
    }
    expect(await sessionCount(userId)).toBe(0);
  });

  it("stores a rotated password exactly as typed and enforces the 12-128 length policy", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    await expect(
      applyStaffPasswordCredential(db, {
        email: PASSWORD_EMAIL,
        action: "rotate",
        newPassword: "Short!2026a",
      }),
    ).rejects.toThrow(/12/);
    await expect(
      applyStaffPasswordCredential(db, {
        email: PASSWORD_EMAIL,
        action: "rotate",
        newPassword: "x".repeat(129),
      }),
    ).rejects.toThrow(/128/);
    expect((await signInStaff(PASSWORD_EMAIL, PASSWORD_VALUE)).response.status).toBe(200);

    await applyStaffPasswordCredential(db, {
      email: PASSWORD_EMAIL,
      action: "rotate",
      newPassword: PADDED_VALUE,
    });
    expect((await signInViaRoute(PASSWORD_EMAIL, PADDED_VALUE.trim())).status).toBe(401);
    expect((await signInStaff(PASSWORD_EMAIL, PADDED_VALUE)).response.status).toBe(200);
  });

  it("returns every cookie with private no-store and a preserved Vary on a successful route sign-in", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const raw = await toNextJsHandler(getStaffAuth()).POST(
      new Request("http://localhost/api/staff-auth/sign-in/email", {
        method: "POST",
        headers: {
          origin: "http://localhost:3000",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: PASSWORD_EMAIL,
          password: PASSWORD_VALUE,
          rememberMe: true,
        }),
      }),
    );
    expect(raw.status).toBe(200);
    const rawCookieNames = raw.headers
      .getSetCookie()
      .map((cookie) => cookie.split("=")[0]);

    const response = await signInViaRoute(PASSWORD_EMAIL, PASSWORD_VALUE);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const vary = (response.headers.get("vary") ?? "")
      .split(",")
      .map((value) => value.trim().toLowerCase());
    expect(vary).toContain("cookie");
    for (const value of (raw.headers.get("vary") ?? "").split(",")) {
      if (value.trim()) {
        expect(vary).toContain(value.trim().toLowerCase());
      }
    }
    const cookies = response.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThanOrEqual(1);
    expect(cookies.map((cookie) => cookie.split("=")[0])).toEqual(rawCookieNames);
    expect(cookies.some((cookie) => cookie.startsWith("qos-staff.session_token="))).toBe(true);
    const body = (await response.json()) as { user?: { email?: string } };
    expect(body.user?.email).toBe(PASSWORD_EMAIL);
  });

  it("rotates through the CLI with the password piped on stdin and never prints it", async () => {
    await registerStaff(PASSWORD_EMAIL, PASSWORD_VALUE, "Shared Fixture");
    const host = new URL(integrationDatabaseUrl).hostname;
    const result = runRotateCli(
      ["--database-host", host, "--email", PASSWORD_EMAIL, "--action", "rotate"],
      { DATABASE_URL: integrationDatabaseUrl },
      `${PADDED_VALUE}\n`,
    );
    expect(result.status).toBe(0);
    expect(result.output).not.toContain(PADDED_VALUE.trim());
    expect(JSON.parse(result.stdout)).toMatchObject({
      action: "rotate",
      credentialStatus: "rotated",
    });
    expect((await signInViaRoute(PASSWORD_EMAIL, PASSWORD_VALUE)).status).toBe(401);
    expect((await signInStaff(PASSWORD_EMAIL, PADDED_VALUE)).response.status).toBe(200);
  });
});
