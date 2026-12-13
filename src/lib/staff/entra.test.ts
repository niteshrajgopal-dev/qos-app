import { randomUUID } from "node:crypto";

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { GET as myMemberships } from "@/app/api/staff/me/memberships/route";
import { POST as requestAccess } from "@/app/api/staff/access-requests/route";
import { POST as redeem } from "@/app/api/staff/invitations/redeem/route";
import { closeDbConnection } from "@/db";
import {
  hasIntegrationDatabase,
  integrationDatabaseUrl,
  resetAndMigrate,
} from "@/db/test-utils";
import { quotesLocationFixtures } from "@/lib/seed/fixtures/quotes-locations";
import { requireAdministratorMembership } from "@/lib/staff/auth";
import { getStaffAuth } from "@/lib/staff/auth-server";
import {
  entraAccountId,
  readStaffEntra,
  staffEntraRequested,
} from "@/lib/staff/entra";
import { approveQuotesRequest } from "@/lib/staff/quotes-dev-approval";
import {
  flowerTenantFixture,
  quotesTenantFixture,
} from "@/lib/tenant/fixtures";
import {
  createTenantHierarchy,
  ensureSeedLocation,
} from "@/lib/tenant/repository";

const origin =
  "https://ca-qos-dev-api.gentleplant-cc8574e8.uaenorth.azurecontainerapps.io";
const env = {
  QOS_ENVIRONMENT: "dev" as const,
  STAFF_BETTER_AUTH_URL: origin,
  STAFF_BETTER_AUTH_SECRET: randomUUID(),
  STAFF_ENTRA_TENANT_ID: randomUUID(),
  STAFF_ENTRA_CLIENT_ID: randomUUID(),
  STAFF_ENTRA_USER_ID: randomUUID(),
  STAFF_ENTRA_CLIENT_SECRET: randomUUID(),
  QUOTES_DEV_ADMIN_EMAIL: "applicant@example.test",
};
const authority =
  "https://login.microsoftonline.com/" + env.STAFF_ENTRA_TENANT_ID;
const issuer = authority + "/v2.0";
const redirect = origin + "/api/staff-auth/callback/microsoft";
const body = {
  provider: "microsoft",
  callbackURL: "/staff/sign-in",
  errorCallbackURL: "/staff/sign-in?microsoft=failed",
  disableRedirect: true,
};

it("requires the exact development host and an explicit, complete binding", () => {
  expect(staffEntraRequested({})).toBe(false);
  expect(readStaffEntra(env)?.accountId).toBe(entraAccountId(env));
  for (const changes of [
    { QOS_ENVIRONMENT: "prod" },
    { STAFF_BETTER_AUTH_URL: origin + ".example.test" },
    { STAFF_ENTRA_TENANT_ID: "common" },
    { STAFF_ENTRA_USER_ID: "" },
    { STAFF_ENTRA_CLIENT_ID: "" },
    { STAFF_ENTRA_CLIENT_SECRET: "" },
    { QUOTES_DEV_ADMIN_EMAIL: "" },
  ]) {
    expect(staffEntraRequested({ ...env, ...changes })).toBe(true);
    expect(readStaffEntra({ ...env, ...changes })).toBeNull();
  }
});

function post(path: string, data: object) {
  return getStaffAuth().handler(
    new Request(origin + "/api/staff-auth/" + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(data),
    }),
  );
}
function cookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

describe.skipIf(!hasIntegrationDatabase())(
  "Quotes development Microsoft sign-in",
  () => {
    let connection: Awaited<ReturnType<typeof resetAndMigrate>>;
    let signing: Awaited<ReturnType<typeof generateKeyPair>>;
    let signedToken: string;
    let exchange: URLSearchParams;
    const unexpectedUrls: string[] = [];
    beforeAll(async () => {
      vi.stubEnv("DATABASE_URL", integrationDatabaseUrl);
      for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
      connection = await resetAndMigrate();
      signing = await generateKeyPair("RS256");
      const jwk = {
        ...(await exportJWK(signing.publicKey)),
        kid: "test",
        alg: "RS256",
        use: "sig",
      };
      vi.stubGlobal(
        "fetch",
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(input, init);
          if (req.url === issuer + "/.well-known/openid-configuration")
            return Response.json({
              issuer,
              jwks_uri: authority + "/discovery/v2.0/keys",
              authorization_endpoint: authority + "/oauth2/v2.0/authorize",
              token_endpoint: authority + "/oauth2/v2.0/token",
              id_token_signing_alg_values_supported: ["RS256"],
            });
          if (req.url === authority + "/discovery/v2.0/keys")
            return Response.json({ keys: [jwk] });
          if (req.url === authority + "/oauth2/v2.0/token") {
            exchange = new URLSearchParams(await req.text());
            return Response.json({
              access_token: "test-token",
              token_type: "Bearer",
              expires_in: 3600,
              id_token: signedToken,
            });
          }
          unexpectedUrls.push(req.url);
          throw new Error("Unexpected external request");
        },
      );
    });
    afterAll(async () => {
      closeDbConnection();
      await connection?.sql.end();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      expect(unexpectedUrls).toEqual([]);
    });
    async function login(
      changes: Record<string, unknown> = {},
      differentKey = false,
    ) {
      const start = await post("sign-in/social", body);
      expect(start.status).toBe(200);
      const url = new URL((await start.json()).url);
      expect(url.origin + url.pathname).toBe(
        authority + "/oauth2/v2.0/authorize",
      );
      const params = url.searchParams;
      expect(params.get("redirect_uri")).toBe(redirect);
      expect(params.get("scope")?.split(" ").sort()).toEqual([
        "openid",
        "profile",
      ]);
      expect(params.get("response_type")).toBe("code");
      expect(params.get("nonce")).toBeTruthy();
      expect(params.get("code_challenge_method")).toBe("S256");
      const now = Math.floor(Date.now() / 1000);
      signedToken = await new SignJWT({
        oid: env.STAFF_ENTRA_USER_ID,
        tid: env.STAFF_ENTRA_TENANT_ID,
        nonce: params.get("nonce"),
        iss: issuer,
        aud: env.STAFF_ENTRA_CLIENT_ID,
        iat: now,
        exp: now + 300,
        sub: "pairwise-subject",
        name: "Applicant",
        ...changes,
      })
        .setProtectedHeader({ alg: "RS256", kid: "test" })
        .sign(
          differentKey
            ? (await generateKeyPair("RS256")).privateKey
            : signing.privateKey,
        );
      const callback = new URL(redirect);
      callback.searchParams.set("code", "synthetic");
      callback.searchParams.set("state", params.get("state")!);
      const run = () =>
        getStaffAuth().handler(
          new Request(callback, { headers: { cookie: cookies(start) } }),
        );
      return { result: await run(), replay: run };
    }
    it("refuses injected scopes, token sign-in, custom redirects and account linking", async () => {
      for (const change of [
        { scopes: ["Mail.Read"] },
        { idToken: { token: "test" } },
        { callbackURL: "/other" },
        { provider: "google" },
      ]) {
        expect((await post("sign-in/social", { ...body, ...change })).ok).toBe(
          false,
        );
      }
      for (const path of [
        "sign-up/email",
        "link-social",
        "unlink-account",
        "get-access-token",
        "refresh-token",
      ]) {
        expect((await post(path, body)).status).toBe(404);
      }
    });
    it("rejects incorrect user, tenant, issuer, audience, nonce, expiry or signature before creating staff", async () => {
      for (const changes of [
        {
          oid: randomUUID(),
          email: env.QUOTES_DEV_ADMIN_EMAIL,
          email_verified: true,
        },
        { tid: randomUUID() },
        { iss: "https://example.test" },
        { aud: randomUUID() },
        { nonce: "incorrect" },
        { exp: 1 },
        {},
      ]) {
        const { result } = await login(
          changes,
          Object.keys(changes).length === 0,
        );
        expect(cookies(result)).not.toContain("qos-staff.session_token=");
        expect(result.headers.get("location")).toContain("microsoft=failed");
      }
      expect(
        await connection.sql`select id from qos.staff_auth_users`,
      ).toHaveLength(0);
    });
    it("refuses to link to an existing verified password user with the same address", async () => {
      const id = randomUUID();
      const { sql } = connection;
      await sql`insert into qos.staff_auth_users (id,name,email,email_verified)
        values (${id},'Password user',${env.QUOTES_DEV_ADMIN_EMAIL},true)`;
      await sql`insert into qos.staff_auth_accounts (id,user_id,account_id,provider_id,password)
        values (${randomUUID()},${id},${id},'credential','fixture')`;
      try {
        const { result } = await login();
        expect(cookies(result)).not.toContain("qos-staff.session_token=");
        expect(
          await sql`select provider_id from qos.staff_auth_accounts`,
        ).toMatchObject([{ provider_id: "credential" }]);
      } finally {
        await sql`delete from qos.staff_auth_users where id=${id}`;
      }
    });
    it("binds a signed identity without email, then requires a separate Quotes approval", async () => {
      const start = new Date(Date.now() - 60_000).toISOString();
      const { db, sql } = connection;
      const quotes = await createTenantHierarchy(db, quotesTenantFixture());
      const other = await createTenantHierarchy(db, flowerTenantFixture());
      for (const {
        publicId,
        name,
        slug,
        timezone,
      } of quotesLocationFixtures.slice(1)) {
        await ensureSeedLocation(db, {
          tenantId: quotes.tenant.id,
          brandId: quotes.brand.id,
          publicId,
          name,
          slug,
          timezone,
        });
      }
      const { result, replay } = await login();
      expect(result.headers.get("location")).toMatch(/\/staff\/sign-in$/);
      expect(cookies(result)).toContain("qos-staff.session_token=");
      expect(exchange.get("code_verifier")).toBeTruthy();
      expect(exchange.get("client_secret")).toEqual(
        env.STAFF_ENTRA_CLIENT_SECRET,
      );
      expect(cookies(await replay())).not.toContain("qos-staff.session_token=");
      const headers = {
        cookie: cookies(result),
        "content-type": "application/json",
      };
      const me = new Request(origin + "/api/staff/me/memberships", { headers });
      expect((await (await myMemberships(me)).json()).memberships).toEqual([]);
      await sql`update qos.staff_auth_accounts set password='fixture' where provider_id='microsoft'`;
      expect((await myMemberships(me)).status).toBe(401);
      await sql`update qos.staff_auth_accounts set password=null where provider_id='microsoft'`;
      const submit = (tenantPublicId: string) =>
        requestAccess(
          new Request(origin + "/api/staff/access-requests", {
            method: "POST",
            headers,
            body: JSON.stringify({ tenantPublicId }),
          }),
        );
      expect((await submit(other.tenant.publicId)).status).toBe(403);
      expect(
        (
          await redeem(
            new Request(origin + "/api/staff/invitations/redeem", {
              method: "POST",
              headers,
              body: "{}",
            }),
          )
        ).status,
      ).toBe(403);
      const request = await submit(quotes.tenant.publicId);
      expect(request.status).toBe(201);
      const pending = await request.json();
      expect(pending.status).toBe("pending");
      const input = {
        email: env.QUOTES_DEV_ADMIN_EMAIL,
        accountId: entraAccountId(env),
        operator: "test-operator",
        start,
        requestId: pending.id,
        apply: false,
      };
      expect(await approveQuotesRequest(db, input)).toBe("eligible");
      expect((await (await myMemberships(me)).json()).memberships).toEqual([]);
      expect(await approveQuotesRequest(db, { ...input, apply: true })).toBe(
        "approved",
      );
      const after = await (await myMemberships(me)).json();
      expect(after.memberships).toHaveLength(1);
      await requireAdministratorMembership(db, quotes.tenant.id, after.subject);
      await expect(
        requireAdministratorMembership(db, other.tenant.id, after.subject),
      ).rejects.toThrow();
      expect(cookies((await login()).result)).toContain(
        "qos-staff.session_token=",
      );
      expect(
        await sql`select email,email_verified from qos.staff_auth_users`,
      ).toMatchObject([{ email: input.email, email_verified: false }]);
      expect(
        await sql`select account_id,provider_id,password,access_token,refresh_token,id_token from qos.staff_auth_accounts`,
      ).toMatchObject([
        {
          account_id: input.accountId,
          provider_id: "microsoft",
          password: null,
          access_token: null,
          refresh_token: null,
          id_token: null,
        },
      ]);
    });
  },
);
