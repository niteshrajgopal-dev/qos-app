import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { DbClient } from "@/db/client";
import {
  staffAccessRequestLocations,
  staffAccessRequests,
  staffLocationScopes,
  staffMemberships,
} from "@/db/schema";
import { recordTenantAuditEventInTx } from "@/lib/audit/tenant-audit";
import { buildDatabaseUrl } from "@/lib/database-url";
import type { EnvSource } from "@/lib/env";
import { requireOperatorIdentity } from "@/lib/platform/operator-auth";
import { QUOTES_TENANT_PUBLIC_ID } from "@/lib/seed/constants";
import { assertDevOnlySeedTarget } from "@/lib/seed/dev-only-environment";
import { entraAccountId, staffEntraIdentity } from "@/lib/staff/entra";
import { setTenantContext } from "@/lib/tenant/context";

// Operator job only. Neither the browser nor the requester chooses the grant.
const branchIds = ["loc_quotes_al_ain_zoo", "loc_quotes_hbz", "loc_quotes_hct"];
const role = "administrator";
const policy = staffEntraIdentity.extend({
  QUOTES_DEV_REQUEST_ID: z.uuid(),
  QUOTES_DEV_APPROVAL_START: z.iso.datetime(),
  QUOTES_DEV_OPERATOR_SUBJECT: z.string().regex(/^[a-zA-Z0-9._:-]{3,128}$/),
  PLATFORM_OPERATOR_API_KEY: z.string().min(1),
});

export function readQuotesApproval(
  env: EnvSource,
  key: string,
  args: string[],
) {
  const config = policy.parse(env);
  const target = new URL(buildDatabaseUrl(env));
  if (
    !["postgresql:", "postgres:"].includes(target.protocol) ||
    target.hostname !== "psql-qos-dev.postgres.database.azure.com" ||
    target.pathname !== "/qos_db" ||
    (target.port && target.port !== "5432") ||
    (target.search && target.search !== "?sslmode=require") ||
    target.hash
  ) {
    throw new Error("Unexpected database target.");
  }
  assertDevOnlySeedTarget({
    QOS_ENVIRONMENT: config.QOS_ENVIRONMENT,
    DB_HOST: target.hostname,
    DB_NAME: target.pathname,
    CONTAINER_APP_NAME: env.CONTAINER_APP_NAME,
  });
  if (args.length && (args.length !== 1 || args[0] !== "--apply")) {
    throw new Error("Only --apply is supported.");
  }
  const operator = requireOperatorIdentity(
    new Headers({
      "x-qos-operator-key": key,
      "x-qos-operator-subject": config.QUOTES_DEV_OPERATOR_SUBJECT,
    }),
    config.PLATFORM_OPERATOR_API_KEY,
  );
  if (operator.subject.toLowerCase() === config.STAFF_ENTRA_USER_ID)
    throw new Error("A separate operator is required.");
  return {
    operator: operator.subject,
    requestId: config.QUOTES_DEV_REQUEST_ID,
    email: config.QUOTES_DEV_ADMIN_EMAIL,
    accountId: entraAccountId(config),
    start: config.QUOTES_DEV_APPROVAL_START,
    apply: args[0] === "--apply",
  };
}

export async function approveQuotesRequest(
  db: DbClient,
  input: ReturnType<typeof readQuotesApproval>,
) {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`set local role qos_app`);
      const [target] = await tx.execute<{ tenant_id: string | null }>(sql`
      select qos.resolve_tenant_id_by_public_id(${QUOTES_TENANT_PUBLIC_ID}) as tenant_id
    `);
      const tenantId = target?.tenant_id;
      if (!tenantId) throw new Error("Quotes is unavailable.");
      await setTenantContext(tx, tenantId);

      // Only the pinned Microsoft binding may receive this grant. Neither
      // a verified email nor a different linked provider is sufficient.
      const [request] = await tx.execute<{ subject: string }>(sql`
      select u.id as subject
      from qos.staff_access_requests r
      join qos.staff_auth_users u on u.id = r.requester_subject
      join qos.tenants t on t.id = r.tenant_id
      where r.id = ${input.requestId} and t.id = ${tenantId} and t.status = 'active'
        and r.status = 'pending' and r.version = 1
        and u.id <> ${input.operator}
        and u.email = ${input.email} and r.requester_email = u.email
        and ${input.start}::timestamptz between now() - interval '24 hours' and now()
        and u.created_at >= ${input.start}::timestamptz
        and r.created_at >= u.created_at
        and (select count(*) from qos.staff_auth_accounts a where a.user_id = u.id) = 1
        and exists (select 1 from qos.staff_auth_accounts a
          where a.user_id = u.id and a.provider_id = 'microsoft'
            and a.account_id = ${input.accountId} and a.password is null)
        and not exists (select 1 from qos.list_active_staff_memberships(u.id))
        and not exists (select 1 from qos.staff_identities i
          join qos.staff_memberships m on m.staff_identity_id = i.id
          where i.provider_subject = u.id and m.tenant_id = t.id)
      for update of r, u
      for share of t
    `);
      if (!request) throw new Error("Ineligible or stale Quotes request.");

      const branches = await tx.execute<{ id: string; public_id: string }>(sql`
      select id, public_id from qos.locations
      where tenant_id = ${tenantId} and status = 'active'
      order by public_id for share
    `);
      if (
        branches.length !== branchIds.length ||
        branches.some((branch) => !branchIds.includes(branch.public_id))
      ) {
        throw new Error("Quotes branch scope changed.");
      }
      if (!input.apply) return "eligible";

      // Resolve the verified subject via the same RLS-aware function as staff login.
      const [identity] = await tx.execute<{ identity_id: string }>(sql`
      select identity_id from qos.ensure_staff_identity(${request.subject}, ${input.email})
    `);
      const [{ membershipId }] = await tx
        .insert(staffMemberships)
        .values({
          tenantId,
          staffIdentityId: identity.identity_id,
          role,
          status: "active",
        })
        .returning({ membershipId: staffMemberships.id });
      const scopes = branches.map(({ id }) => ({ tenantId, locationId: id }));
      await tx.insert(staffLocationScopes).values(
        scopes.map((scope) => ({
          ...scope,
          staffMembershipId: membershipId,
        })),
      );
      await tx.insert(staffAccessRequestLocations).values(
        scopes.map((scope) => ({
          ...scope,
          accessRequestId: input.requestId,
        })),
      );

      const [decision] = await tx
        .update(staffAccessRequests)
        .set({
          status: "approved",
          decidedBySubject: input.operator,
          decidedRole: role,
          decidedAt: sql`now()`,
          updatedAt: sql`now()`,
          version: 2,
        })
        .where(
          and(
            eq(staffAccessRequests.tenantId, tenantId),
            eq(staffAccessRequests.id, input.requestId),
            eq(staffAccessRequests.version, 1),
            eq(staffAccessRequests.status, "pending"),
          ),
        )
        .returning({ version: staffAccessRequests.version });
      if (!decision) throw new Error("Request changed during approval.");

      await recordTenantAuditEventInTx(tx, {
        tenantId,
        actorSubject: input.operator,
        actorClass: "operator",
        action: "staff.access_request.approve",
        entityType: "staff_access_request",
        entityPublicId: input.requestId,
        entityVersion: decision.version,
        correlationId: input.requestId,
        changeSummary: {
          role,
          membershipId,
          locationIds: scopes.map((scope) => scope.locationId),
        },
      });
      return "approved";
    },
    { isolationLevel: "serializable" },
  );
}
