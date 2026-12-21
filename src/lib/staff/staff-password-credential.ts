import { parseArgs } from "node:util";

import { hashPassword, verifyPassword } from "better-auth/crypto";
import { and, desc, eq, sql } from "drizzle-orm";

import type { DbClient } from "@/db/client";
import {
  locations,
  staffAuthAccounts,
  staffAuthSessions,
  staffAuthUsers,
  staffLocationScopes,
  storefrontCheckoutPaymentRefunds,
  tenantAuditEvents,
  tenants,
} from "@/db/schema";
import { sanitizeAuditChangeSummary } from "@/lib/audit/tenant-audit";
import type { EnvSource } from "@/lib/env";
import { setTenantContext } from "@/lib/tenant/context";

export class StaffPasswordCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaffPasswordCredentialError";
  }
}

export type StaffPasswordCredentialAction = "rotate" | "disable";

export type StaffPasswordCredentialArgs = {
  databaseHost: string;
  email: string;
  action: StaffPasswordCredentialAction;
  audit: boolean;
};

export type RedactedStaffGrant = {
  tenantPublicId: string;
  role: "administrator" | "user";
  status: "active" | "revoked";
  branches: { publicId: string }[];
};

export type RedactedStaffActivity = {
  action: string;
  entityType: string;
  entityPublicId: string;
  occurredAt: string;
  changeSummary: Record<string, unknown>;
};

export type RedactedStaffRefund = {
  publicId: string;
  status: string;
  amountMinor: number;
  currency: string;
  createdAt: string;
  tenantPublicId: string;
};

export type StaffPasswordCredentialResult = {
  action: StaffPasswordCredentialAction;
  credentialStatus: "rotated" | "disabled";
  sessionsInvalidated: number;
  email: string;
  ssoAccountsUntouched: true;
  grants?: RedactedStaffGrant[];
  adminActivity?: RedactedStaffActivity[];
  refunds?: RedactedStaffRefund[];
};

const CREDENTIAL_PROVIDER = "credential";

function redactEmail(email: string) {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.indexOf("@");
  if (at <= 0) {
    return "[redacted]";
  }
  const local = trimmed.slice(0, at);
  const domainHead = trimmed.slice(at + 1).split(".")[0] ?? "";
  return `${local.slice(0, 1)}***@${domainHead.slice(0, 1)}***`;
}

export function parseStaffPasswordCredentialArgs(
  argv: string[],
): StaffPasswordCredentialArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      "database-host": { type: "string" },
      email: { type: "string" },
      action: { type: "string" },
      audit: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  const databaseHost = values["database-host"]?.trim() ?? "";
  const email = values.email?.trim().toLowerCase() ?? "";
  const action = values.action?.trim() ?? "";

  if (!databaseHost) {
    throw new StaffPasswordCredentialError("--database-host is required.");
  }
  if (!email) {
    throw new StaffPasswordCredentialError("--email is required.");
  }
  if (action !== "rotate" && action !== "disable") {
    throw new StaffPasswordCredentialError(
      "--action must be rotate or disable.",
    );
  }

  return {
    databaseHost,
    email,
    action,
    audit: values.audit === true,
  };
}

export function readRotationPassword(env: EnvSource): string {
  const password = env.QOS_STAFF_PASSWORD_ROTATION?.trim() ?? "";
  if (!password) {
    throw new StaffPasswordCredentialError(
      "QOS_STAFF_PASSWORD_ROTATION is required for rotate. Pass it as an environment variable, never as a CLI flag.",
    );
  }
  return password;
}

async function hashStaffPassword(password: string) {
  const passwordHash = await hashPassword(password);
  if (
    passwordHash === password ||
    passwordHash.includes(password) ||
    !(await verifyPassword({ hash: passwordHash, password }))
  ) {
    throw new StaffPasswordCredentialError(
      "Staff password hashing did not produce a verifiable hash.",
    );
  }
  return passwordHash;
}

type MembershipRow = {
  tenantId: string;
  tenantPublicId: string;
  tenantName: string;
  membershipId: string;
  role: "administrator" | "user";
};

async function loadRedactedAudit(
  tx: Parameters<Parameters<DbClient["transaction"]>[0]>[0],
  userId: string,
): Promise<{
  grants: RedactedStaffGrant[];
  adminActivity: RedactedStaffActivity[];
  refunds: RedactedStaffRefund[];
}> {
  const memberships = await tx.execute<MembershipRow>(sql`
    SELECT
      tenant_id AS "tenantId",
      tenant_public_id AS "tenantPublicId",
      tenant_name AS "tenantName",
      membership_id AS "membershipId",
      role
    FROM qos.list_active_staff_memberships(${userId})
  `);
  const rows = Array.isArray(memberships) ? memberships : [];
  const grants: RedactedStaffGrant[] = [];
  const adminActivity: RedactedStaffActivity[] = [];
  const refunds: RedactedStaffRefund[] = [];

  for (const membership of rows) {
    await setTenantContext(tx, membership.tenantId);
    const branches = await tx
      .select({ publicId: locations.publicId })
      .from(staffLocationScopes)
      .innerJoin(
        locations,
        and(
          eq(locations.tenantId, staffLocationScopes.tenantId),
          eq(locations.id, staffLocationScopes.locationId),
        ),
      )
      .where(eq(staffLocationScopes.staffMembershipId, membership.membershipId));

    grants.push({
      tenantPublicId: membership.tenantPublicId,
      role: membership.role,
      status: "active",
      branches,
    });

    const events = await tx
      .select({
        action: tenantAuditEvents.action,
        entityType: tenantAuditEvents.entityType,
        entityPublicId: tenantAuditEvents.entityPublicId,
        occurredAt: tenantAuditEvents.occurredAt,
        changeSummary: tenantAuditEvents.changeSummary,
      })
      .from(tenantAuditEvents)
      .where(eq(tenantAuditEvents.actorSubject, userId))
      .orderBy(desc(tenantAuditEvents.occurredAt))
      .limit(20);

    for (const event of events) {
      adminActivity.push({
        action: event.action,
        entityType: event.entityType,
        entityPublicId: event.entityPublicId,
        occurredAt: event.occurredAt.toISOString(),
        changeSummary: sanitizeAuditChangeSummary(event.changeSummary) as Record<
          string,
          unknown
        >,
      });
    }

    const tenantRefunds = await tx
      .select({
        publicId: storefrontCheckoutPaymentRefunds.publicId,
        status: storefrontCheckoutPaymentRefunds.status,
        amountMinor: storefrontCheckoutPaymentRefunds.amountMinor,
        currency: storefrontCheckoutPaymentRefunds.currency,
        createdAt: storefrontCheckoutPaymentRefunds.createdAt,
      })
      .from(storefrontCheckoutPaymentRefunds)
      .where(eq(storefrontCheckoutPaymentRefunds.requestedBySubject, userId))
      .orderBy(desc(storefrontCheckoutPaymentRefunds.createdAt))
      .limit(20);

    const [tenant] = await tx
      .select({ publicId: tenants.publicId })
      .from(tenants)
      .where(eq(tenants.id, membership.tenantId))
      .limit(1);

    for (const refund of tenantRefunds) {
      refunds.push({
        publicId: refund.publicId,
        status: refund.status,
        amountMinor: refund.amountMinor,
        currency: refund.currency,
        createdAt: refund.createdAt.toISOString(),
        tenantPublicId: tenant?.publicId ?? membership.tenantPublicId,
      });
    }
  }

  return { grants, adminActivity, refunds };
}

export async function applyStaffPasswordCredential(
  db: DbClient,
  input: {
    email: string;
    action: StaffPasswordCredentialAction;
    newPassword?: string;
    audit?: boolean;
    operatorSubject?: string;
  },
): Promise<StaffPasswordCredentialResult> {
  const email = input.email.trim().toLowerCase();
  if (!email) {
    throw new StaffPasswordCredentialError("A target email is required.");
  }
  if (input.action === "rotate" && !input.newPassword?.trim()) {
    throw new StaffPasswordCredentialError(
      "QOS_STAFF_PASSWORD_ROTATION is required for rotate.",
    );
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`set local role qos_app`);

    const [user] = await tx
      .select({ id: staffAuthUsers.id, email: staffAuthUsers.email })
      .from(staffAuthUsers)
      .where(eq(staffAuthUsers.email, email))
      .limit(1);
    if (!user) {
      throw new StaffPasswordCredentialError("Staff account was not found.");
    }

    const accounts = await tx
      .select({
        id: staffAuthAccounts.id,
        providerId: staffAuthAccounts.providerId,
        password: staffAuthAccounts.password,
      })
      .from(staffAuthAccounts)
      .where(eq(staffAuthAccounts.userId, user.id));

    if (accounts.some((account) => account.providerId === "microsoft")) {
      throw new StaffPasswordCredentialError(
        "Refusing to change a Microsoft Entra / SSO staff account.",
      );
    }

    const credential = accounts.find(
      (account) => account.providerId === CREDENTIAL_PROVIDER,
    );
    if (!credential) {
      throw new StaffPasswordCredentialError(
        "Staff password credential was not found.",
      );
    }

    const sessions = await tx
      .select({ id: staffAuthSessions.id })
      .from(staffAuthSessions)
      .where(eq(staffAuthSessions.userId, user.id));

    if (input.action === "rotate") {
      const passwordHash = await hashStaffPassword(input.newPassword!.trim());
      await tx
        .update(staffAuthAccounts)
        .set({ password: passwordHash, updatedAt: new Date() })
        .where(eq(staffAuthAccounts.id, credential.id));
    } else {
      await tx
        .update(staffAuthAccounts)
        .set({ password: null, updatedAt: new Date() })
        .where(eq(staffAuthAccounts.id, credential.id));
    }

    await tx
      .delete(staffAuthSessions)
      .where(eq(staffAuthSessions.userId, user.id));

    const result: StaffPasswordCredentialResult = {
      action: input.action,
      credentialStatus: input.action === "rotate" ? "rotated" : "disabled",
      sessionsInvalidated: sessions.length,
      email: redactEmail(user.email),
      ssoAccountsUntouched: true,
    };

    if (input.audit) {
      const audit = await loadRedactedAudit(tx, user.id);
      result.grants = audit.grants;
      result.adminActivity = audit.adminActivity;
      result.refunds = audit.refunds;
    }

    return result;
  });
}
