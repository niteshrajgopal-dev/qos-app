import { expectedPublication } from "@/lib/payments-service/publication";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { recordTenantAuditEventInTx } from "@/lib/audit/tenant-audit";
import { checkPublication, checkMerchantCard, checkSandboxManifest } from "@/lib/payments-service/client";
import type { DbClient } from "@/db/client";
import type { EnvSource } from "@/lib/env";
import { PAYMENTS_EVENT_SIGNING_SECRET_ENV, readPaymentsServiceApiConfig } from "@/lib/payments-service/config";
import { parseEventSigningKeys } from "@/lib/payments-service/event-signature";
import { requireAdministratorMembership } from "@/lib/staff/auth";
import { resolveStaffDisplayNames } from "@/lib/staff/staff-display-names";
import { StorefrontConflictError, StorefrontError } from "@/lib/storefront/storefronts";
import { withTenantContext, type DbTransaction } from "@/lib/tenant/context";
import {
  defaultCheckoutCopy, defaultTenantPaymentSettings, toPublicStorefrontPaymentSettings,
  validateTenantPaymentSettings, type TenantPaymentSettingsDocument,
} from "./contract";
import { buildAdminView, loadPublicContext, loadSettingsRows, loadStorefrontScope } from "./repository";
import { boundBranches, lockRouting, readRoute, registeredReturnHost, routePolicy } from "./routing";
import { assertSetupBasis, setupBasis } from "./setup-policy";

type Target = { tenantId: string; storefrontPublicId: string; subject: string };

const proposal = z.strictObject({
  basis: setupBasis,
  expectedDraftRevision: z.number().int().nonnegative(),
  tenant: z.unknown(),
  returnUrl: z.string().max(512),
  cancelUrl: z.string().max(512),
  action: z.enum(["check", "activate", "rollback"]),
});

function connection(env: EnvSource, applicationId: string | null) {
  let service = null;
  let inboxConfigured = false;
  try {
    service = readPaymentsServiceApiConfig(env);
  } catch { /* Report incomplete configuration without returning deployment settings. */ }
  try {
    inboxConfigured = parseEventSigningKeys(env[PAYMENTS_EVENT_SIGNING_SECRET_ENV]).length > 0;
  } catch { /* A missing or malformed signing key is never sent to the browser. */ }

  const identity = env.CONTAINER_APP_NAME;
  return {
    applicationId,
    serviceName: identity && /^[a-z][a-z0-9-]{1,62}$/.test(identity) ? identity : null,
    // A configured client ID is a hint. The SDK can also use system-assigned identity.
    serviceIdentity: env.AZURE_CLIENT_ID && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(env.AZURE_CLIENT_ID)
      ? env.AZURE_CLIENT_ID : null,
    applicationMatches: !!service && service.applicationId === applicationId &&
      service.allowedRedirectHosts.includes("checkout.stripe.com"),
    inboxPath: "/api/webhooks/payments",
    inboxConfigured,
  };
}

// Read the same publication and merchant directory used at checkout. Never borrow
// a Studio operator's session or infer fresh provider authorization from local pins.
async function readSetup(db: DbClient, target: Target, env: EnvSource, body?: { value: unknown }) {
  const { tenantId, subject, storefrontPublicId } = target;
  await requireAdministratorMembership(db, tenantId, subject);
  const input = body ? proposal.safeParse(body.value) : null;
  if (input && !input.success) throw new StorefrontError("Invalid payment preview. Check the selected branch and settings.");
  const candidate = input?.data;

  return withTenantContext(db, tenantId, async tx => {
    const store = await loadStorefrontScope(tx, tenantId, storefrontPublicId, "share");
    await lockRouting(tx, store.storefrontId, false);
    const rows = await loadSettingsRows(tx, tenantId, store.storefrontId);
    const context = await loadPublicContext(tx, tenantId, store);
    const { current, draft, publicPreview } = await buildAdminView(tx, tenantId, store, env, { rows, context });
    const { operator } = current;
    const publication = await readRoute(tx, tenantId, store.storefrontId);
    const route = publication?.route;
    const runtime = connection(env, publication?.merchant.applicationId ?? null);

    if (candidate) {
      const branches = await boundBranches(tx, tenantId, store.storefrontId);
      assertSetupBasis(candidate.basis, current.scope, operator, current.configVersion, branches);
      if ((draft?.draftRevision ?? 0) !== candidate.expectedDraftRevision) {
        throw new StorefrontConflictError("Reload the latest draft.", "expectedDraftRevision");
      }
      const tenant = validateTenantPaymentSettings(candidate.tenant, operator.capabilities);
      if (!await registeredReturnHost(tx, tenantId, store.storefrontId, candidate)) {
        throw new StorefrontError("Use this store’s registered HTTPS host and its exact checkout success and cancellation paths.");
      }
      const issues: string[] = [];
      if (candidate.returnUrl !== operator.returnUrl || candidate.cancelUrl !== operator.cancelUrl) {
        issues.push("Have Payments approve the proposed destinations before changing this route.");
      }
      if (!route || !operator.providerAccountId) issues.push("Adopt a published Payments account for this store.");
      if (candidate.action !== "rollback" && !runtime.applicationMatches) issues.push("Check the registered application and hosted checkout redirect.");
      if (candidate.action !== "rollback" && !runtime.inboxConfigured) issues.push("Configure the signed Payments inbox.");
      const owner = candidate.action === "check" ? operator.processingOwner
        : candidate.action === "rollback" ? "legacy_qos" : "payments_service";
      if (owner === "legacy_qos" && !operator.legacyCheckoutReturn.ready) {
        issues.push("Restore the legacy checkout configuration before switching.");
      }
      if (candidate.action === "check" && (!operator.configurationComplete || operator.newCheckoutsBlocked)) {
        issues.push("Resolve the current checkout configuration first.");
      }
      const approval = route && candidate.action !== "check" && owner !== operator.processingOwner
        ? await switchApproval(tx, target, route.id, owner) : null;
      if (candidate.action !== "check" && !allBranchesMatch(route?.policy, branches)) {
        issues.push("Review the active branches against the approved route.");
      }
      const document: TenantPaymentSettingsDocument = {
        ...current, tenant, state: "draft", configVersion: current.configVersion + 1,
      };
      // The proposed owner and edited destinations are a diff, never part of the
      // published binding. Only the tenant's design enters the manifest preview.
      const manifest = toPublicStorefrontPaymentSettings(document, context);
      return {
        kind: "preview" as const,
        tenantPublicId: store.tenantPublicId,
        storefrontPublicId,
        ...candidate.basis,
        action: candidate.action,
        expectedDraftRevision: candidate.expectedDraftRevision,
        currentOwner: operator.processingOwner,
        proposedOwner: owner,
        approval,
        issues,
        manifest,
      };
    }

    const names = await resolveStaffDisplayNames(tx, tenantId, [
      draft?.savedBySubject, rows.published?.publishedBySubject, route?.publishedBy,
    ].filter((v): v is string => !!v));
    const history = (at: Date | null | undefined, actor: string | null | undefined) =>
      at ? { at: at.toISOString(), by: actor ? names.get(actor) ?? null : null } : null;
    const defaults = toPublicStorefrontPaymentSettings({ ...current, tenant: defaultTenantPaymentSettings() }, context);
    const catalogue = defaultCheckoutCopy();
    return {
      kind: "setup" as const,
      storefrontPublicId,
      current,
      publicPreview,
      draft: draft && { configVersion: draft.configVersion, draftRevision: draft.draftRevision, tenant: draft.tenant },
      history: {
        draft: history(rows.draft?.updatedAt, draft?.savedBySubject),
        design: history(rows.published?.publishedAt, rows.published?.publishedBySubject),
        route: history(route?.publishedAt, route?.publishedBy),
      },
      connection: { ...runtime, bindingVersion: route?.bindingVersion ?? null },
      defaults: {
        branding: defaults.branding,
        button: catalogue["action.continueToPayment"],
        confirmation: catalogue["status.succeeded.title"],
      },
    };
  });
}

export type PaymentSetup = Extract<Awaited<ReturnType<typeof readSetup>>, { kind: "setup" }>;
export type PaymentPreview = Extract<Awaited<ReturnType<typeof readSetup>>, { kind: "preview" }>;

export function getPaymentSetup(db: DbClient, target: Target, env: EnvSource = process.env) {
  return readSetup(db, target, env);
}

export function previewPaymentSetup(db: DbClient, target: Target, body: unknown, env: EnvSource = process.env) {
  return readSetup(db, target, env, { value: body });
}

type Owner = "legacy_qos" | "payments_service";

function allBranchesMatch(policy: unknown, branches: readonly { publicId: string; status: string }[]) {
  const ids = routePolicy.safeParse(policy).data?.locationPublicIds;
  return !!ids && ids.length === branches.length &&
    branches.every(b => b.status === "active" && ids.includes(b.publicId));
}

async function switchApproval(tx: DbTransaction, target: Target, source: string, owner: Owner) {
  // Keep previews usable before migration 0070. No approval can be issued by the API.
  const [schema] = await tx.execute<{ ready: boolean }>(
    sql`select to_regclass('qos.payment_route_approvals') is not null as ready`,
  );
  if (!schema?.ready) return null;
  const [row] = await tx.execute<{ id: string; expires: string }>(sql`
    select id, to_char((approved_at + interval '15 minutes') at time zone 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expires
    from qos.payment_route_approvals
    where tenant_id = ${target.tenantId} and source_route_id = ${source}
      and administrator_subject = ${target.subject} and target_owner = ${owner}
      and revoked_at is null and approved_at <= clock_timestamp()
      and approved_at + interval '15 minutes' > clock_timestamp()
    order by approved_at desc, id desc limit 1`);
  return row ? { id: row.id, expiresAt: row.expires } : null;
}

const switchRequest = z.strictObject({
  basis: setupBasis,
  action: z.enum(["activate", "rollback"]),
  approvalId: z.uuid(),
  expectedDraftRevision: z.number().int().nonnegative(),
});

export async function switchPaymentRoute(db: DbClient, target: Target, body: unknown, env: EnvSource = process.env) {
  const { tenantId, storefrontPublicId, subject } = target;
  await requireAdministratorMembership(db, tenantId, subject);
  const parsed = switchRequest.safeParse(body);
  if (!parsed.success) throw new StorefrontError("Select an approved payment route.");
  const { action, basis, approvalId, expectedDraftRevision } = parsed.data;
  const owner = action === "activate" ? "payments_service" : "legacy_qos";
  const stale = () => new StorefrontConflictError("Reload and review the current payment route.", "basis");

  async function review(tx: DbTransaction, write: boolean) {
    const store = await loadStorefrontScope(tx, tenantId, storefrontPublicId, write ? true : "share");
    await lockRouting(tx, store.storefrontId, write);
    const rows = await loadSettingsRows(tx, tenantId, store.storefrontId);
    const context = await loadPublicContext(tx, tenantId, store);
    const { current, draft } = await buildAdminView(tx, tenantId, store, env, { rows, context });
    const { operator } = current;
    const branches = await boundBranches(tx, tenantId, store.storefrontId);
    assertSetupBasis(basis, current.scope, operator, current.configVersion, branches);
    const publication = await readRoute(tx, tenantId, store.storefrontId);
    const route = publication?.route;
    if (!route || route.processingOwner === owner || !operator.providerAccountId ||
        !operator.returnUrl || !operator.cancelUrl || !allBranchesMatch(route.policy, branches) ||
        (draft?.draftRevision ?? 0) !== expectedDraftRevision ||
        (await switchApproval(tx, target, route.id, owner))?.id !== approvalId) throw stale();
    if (owner === "payments_service") {
      const runtime = connection(env, publication.merchant.applicationId);
      if (!runtime.applicationMatches || !runtime.inboxConfigured) throw stale();
    } else if (!operator.legacyCheckoutReturn.ready) throw stale();
    return { store, route, operator, merchant: publication.merchant };
  }

  // No external request under a reservation lock. Rollback remains independent of Payments.
  if (owner === "payments_service") {
    const { operator, route, merchant } = await withTenantContext(db, tenantId, tx => review(tx, false));
    const policy = routePolicy.safeParse(route.policy).data;
    const expected = policy && expectedPublication(merchant, route, policy);
    if (!expected) throw stale();
    const config = readPaymentsServiceApiConfig(env);
    if (await checkSandboxManifest(config) !== "supported" ||
        await checkMerchantCard(config, operator.merchantReference) !== "enabled" ||
        !await checkPublication(config, merchant.merchantReference, expected)) {
      throw new StorefrontError("Verify the published Payments merchant and AED card availability.");
    }
  }
  return withTenantContext(db, tenantId, async tx => {
    const { store, route } = await review(tx, true);
    const [result] = await tx.execute<{ version: number | null }>(sql`
      select qos.apply_payment_route_switch(${tenantId}, ${store.storefrontId}, ${route.routeVersion},
        ${approvalId}, ${owner}, ${subject}) as version`);
    if (result?.version !== route.routeVersion + 1) throw stale();
    await recordTenantAuditEventInTx(tx, {
      tenantId, actorSubject: subject, actorClass: "staff_administrator",
      action: "storefront.payment_route." + action, entityType: "storefront",
      entityPublicId: storefrontPublicId, entityVersion: result.version,
      changeSummary: { previousOwner: route.processingOwner, processingOwner: owner, approvalId },
    });
    return { tenantPublicId: store.tenantPublicId, storefrontPublicId,
      processingOwner: owner, routeVersion: result.version };
  });
}
