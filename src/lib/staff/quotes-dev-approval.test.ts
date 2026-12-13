import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createIntegrationDb,
  hasIntegrationDatabase,
  resetAndMigrate,
} from "@/db/test-utils";
import { quotesLocationFixtures } from "@/lib/seed/fixtures/quotes-locations";
import { submitAccessRequest } from "@/lib/staff/access-requests";
import { entraAccountId } from "@/lib/staff/entra";
import { ensureStaffIdentityRecord } from "@/lib/staff/identity-sync";
import { listActiveStaffMembershipsForSubject } from "@/lib/staff/memberships";
import {
  approveQuotesRequest,
  readQuotesApproval,
} from "@/lib/staff/quotes-dev-approval";
import {
  flowerTenantFixture,
  quotesTenantFixture,
} from "@/lib/tenant/fixtures";
import {
  createTenantHierarchy,
  ensureSeedLocation,
} from "@/lib/tenant/repository";

const operatorKey = randomUUID();
const settings = {
  QOS_ENVIRONMENT: "dev" as const,
  STAFF_ENTRA_TENANT_ID: randomUUID(),
  STAFF_ENTRA_CLIENT_ID: randomUUID(),
  STAFF_ENTRA_USER_ID: randomUUID(),
  DATABASE_URL: "postgresql://psql-qos-dev.postgres.database.azure.com/qos_db",
  QUOTES_DEV_ADMIN_EMAIL: "applicant@example.test",
  QUOTES_DEV_OPERATOR_SUBJECT: "operator-qa",
  QUOTES_DEV_REQUEST_ID: randomUUID(),
  QUOTES_DEV_APPROVAL_START: new Date(Date.now() - 60_000).toISOString(),
  PLATFORM_OPERATOR_API_KEY: operatorKey,
};

it("requires a separate operator key and a pinned development job", () => {
  expect(() => readQuotesApproval(settings, "wrong", [])).toThrow();
  expect(() =>
    readQuotesApproval(settings, operatorKey, ["--tenant", "other"]),
  ).toThrow();
  for (const changes of [
    { QOS_ENVIRONMENT: "production" },
    { CONTAINER_APP_NAME: "qos-staging-api" },
    { DATABASE_URL: "postgresql://other.example.test/qos_db" },
    { DATABASE_URL: settings.DATABASE_URL + "?host=other.example.test" },
    { STAFF_ENTRA_USER_ID: "" },
    { STAFF_ENTRA_TENANT_ID: "common" },
    { QUOTES_DEV_ADMIN_EMAIL: "" },
    { QUOTES_DEV_REQUEST_ID: "" },
    { QUOTES_DEV_OPERATOR_SUBJECT: "" },
    { QUOTES_DEV_OPERATOR_SUBJECT: settings.STAFF_ENTRA_USER_ID },
    { PLATFORM_OPERATOR_API_KEY: "" },
  ]) {
    expect(() =>
      readQuotesApproval({ ...settings, ...changes }, operatorKey, []),
    ).toThrow();
  }
  expect(readQuotesApproval(settings, operatorKey, []).apply).toBe(false);
  expect(readQuotesApproval(settings, operatorKey, ["--apply"]).apply).toBe(
    true,
  );
});

describe.skipIf(!hasIntegrationDatabase())(
  "Quotes operator approval with RLS",
  () => {
    let connection: Awaited<ReturnType<typeof resetAndMigrate>>;
    let quotes: Awaited<ReturnType<typeof createTenantHierarchy>>;
    let other: typeof quotes;

    beforeAll(async () => {
      connection = await resetAndMigrate();
      quotes = await createTenantHierarchy(
        connection.db,
        quotesTenantFixture(),
      );
      other = await createTenantHierarchy(connection.db, flowerTenantFixture());
      for (const {
        publicId,
        name,
        slug,
        timezone,
      } of quotesLocationFixtures.slice(1)) {
        await ensureSeedLocation(connection.db, {
          tenantId: quotes.tenant.id,
          brandId: quotes.brand.id,
          publicId,
          name,
          slug,
          timezone,
        });
      }
    });

    afterAll(async () => {
      await connection?.sql.end();
    });

    async function candidate(tenantPublicId = quotes.tenant.publicId) {
      const { db, sql } = connection;
      const subject = randomUUID();
      const email = `${subject}@example.test`;
      const config = { ...settings, STAFF_ENTRA_USER_ID: randomUUID() };
      await sql`insert into qos.staff_auth_users (id, name, email, email_verified)
      values (${subject}, 'Applicant', ${email}, false)`;
      await sql`insert into qos.staff_auth_accounts (id, user_id, account_id, provider_id, password)
      values (${randomUUID()}, ${subject}, ${entraAccountId(config)}, 'microsoft', null)`;
      const identity = await ensureStaffIdentityRecord(db, subject, email);
      const request = await submitAccessRequest(db, {
        tenantPublicId,
        identity: { subject, email },
      });
      const input = readQuotesApproval(
        {
          ...config,
          QUOTES_DEV_ADMIN_EMAIL: email,
          QUOTES_DEV_REQUEST_ID: request.id,
        },
        operatorKey,
        ["--apply"],
      );
      return { subject, identity, input };
    }

    it("refuses another tenant, a mismatched address, self-approval, stale or unbound requests", async () => {
      const { sql, db } = connection;
      const { input, subject } = await candidate();
      const otherRequest = await candidate(other.tenant.publicId);
      for (const attempt of [
        otherRequest.input,
        { ...input, email: "different@example.test" },
        { ...input, operator: subject },
        { ...input, accountId: entraAccountId(settings) },
        { ...input, start: new Date(Date.now() - 86_500_000).toISOString() },
        { ...input, start: new Date(Date.now() + 60_000).toISOString() },
      ]) {
        await expect(approveQuotesRequest(db, attempt)).rejects.toThrow(
          "Ineligible",
        );
      }
      await sql`insert into qos.staff_auth_accounts (id, user_id, account_id, provider_id, password)
        values (${randomUUID()}, ${subject}, ${subject}, 'credential', 'test-fixture')`;
      await expect(approveQuotesRequest(db, input)).rejects.toThrow(
        "Ineligible",
      );
      await sql`delete from qos.staff_auth_accounts where user_id = ${subject} and provider_id = 'credential'`;
      await sql`update qos.staff_access_requests set version = 2 where id = ${input.requestId}`;
      await expect(approveQuotesRequest(db, input)).rejects.toThrow(
        "Ineligible",
      );
      expect(await listActiveStaffMembershipsForSubject(db, subject)).toEqual(
        [],
      );
    });

    it("rejects existing cross-tenant and revoked memberships and changed branch scope", async () => {
      const { sql, db } = connection;
      const { input, identity } = await candidate();
      await sql`update qos.locations set status = 'suspended' where id = ${quotes.location.id}`;
      await expect(approveQuotesRequest(db, input)).rejects.toThrow(
        "scope changed",
      );
      await sql`update qos.locations set status = 'active' where id = ${quotes.location.id}`;
      await sql`insert into qos.staff_memberships (tenant_id, staff_identity_id, role, status)
      values (${other.tenant.id}, ${identity.id}, 'user', 'active')`;
      await expect(approveQuotesRequest(db, input)).rejects.toThrow(
        "Ineligible",
      );
      await sql`update qos.staff_memberships set tenant_id = ${quotes.tenant.id}, status = 'revoked'
      where staff_identity_id = ${identity.id}`;
      await expect(approveQuotesRequest(db, input)).rejects.toThrow(
        "Ineligible",
      );
    });

    it("rolls back the grant and decision if the audit write fails", async () => {
      const { sql, db } = connection;
      const { input, subject } = await candidate();
      await sql`revoke insert on qos.tenant_audit_events from qos_app`;
      try {
        await expect(approveQuotesRequest(db, input)).rejects.toThrow();
      } finally {
        await sql`grant insert on qos.tenant_audit_events to qos_app`;
      }
      expect(await listActiveStaffMembershipsForSubject(db, subject)).toEqual(
        [],
      );
      const [request] =
        await sql`select status, version from qos.staff_access_requests where id = ${input.requestId}`;
      expect(request).toMatchObject({ status: "pending", version: 1 });
    });

    it("previews without writes and commits exactly one three-branch decision on concurrent approval", async () => {
      const { sql, db } = connection;
      const { subject, input } = await candidate();
      expect(await approveQuotesRequest(db, { ...input, apply: false })).toBe(
        "eligible",
      );
      expect(await listActiveStaffMembershipsForSubject(db, subject)).toEqual(
        [],
      );
      const concurrent = await createIntegrationDb();
      try {
        const outcomes = await Promise.allSettled([
          approveQuotesRequest(db, input),
          approveQuotesRequest(concurrent.db, input),
        ]);
        expect(
          outcomes.filter(({ status }) => status === "fulfilled"),
        ).toHaveLength(1);
      } finally {
        await concurrent.sql.end();
      }
      await expect(approveQuotesRequest(db, input)).rejects.toThrow(
        "Ineligible",
      );
      const memberships = await listActiveStaffMembershipsForSubject(
        db,
        subject,
      );
      expect(memberships).toEqual([
        expect.objectContaining({
          tenantId: quotes.tenant.id,
          role: "administrator",
        }),
      ]);
      const scopes =
        await sql`select l.public_id from qos.staff_location_scopes s
      join qos.locations l on s.location_id = l.id
      join qos.staff_access_request_locations a on a.location_id = l.id
      where s.staff_membership_id = ${memberships[0].membershipId} and a.access_request_id = ${input.requestId}`;
      expect(scopes.map((row) => row.public_id).sort()).toEqual(
        quotesLocationFixtures.map((loc) => loc.publicId).sort(),
      );
      const events =
        await sql`select * from qos.tenant_audit_events where entity_public_id = ${input.requestId}`;
      expect(events).toEqual([
        expect.objectContaining({
          actor_class: "operator",
          actor_subject: input.operator,
          entity_version: 2,
        }),
      ]);
      expect(JSON.stringify(events)).not.toContain(input.email);
    });
  },
);
