import { z } from "zod";

import type { DbClient } from "@/db/client";
import type { EnvSource } from "@/lib/env";
import { PAYMENTS_EVENT_SIGNING_SECRET_ENV, readPaymentsServiceApiConfig } from "@/lib/payments-service/config";
import { parseEventSigningKeys } from "@/lib/payments-service/event-signature";
import { requireAdministratorMembership } from "@/lib/staff/auth";
import { resolveStaffDisplayNames } from "@/lib/staff/staff-display-names";
import { StorefrontConflictError, StorefrontError } from "@/lib/storefront/storefronts";
import { withTenantContext } from "@/lib/tenant/context";
import {
  defaultCheckoutCopy, defaultTenantPaymentSettings, toPublicStorefrontPaymentSettings,
  validateTenantPaymentSettings, type TenantPaymentSettingsDocument,
} from "./contract";
import { buildAdminView, loadPublicContext, loadSettingsRows, loadStorefrontScope } from "./repository";
import { boundBranches, lockRouting, readRoute, registeredReturnHost } from "./routing";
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
      if (!runtime.applicationMatches) issues.push("Check the registered application and hosted checkout redirect.");
      if (!runtime.inboxConfigured) issues.push("Configure the signed Payments inbox.");
      const owner = candidate.action === "check" ? operator.processingOwner
        : candidate.action === "rollback" ? "legacy_qos" : "payments_service";
      if (owner === "legacy_qos" && !operator.legacyCheckoutReturn.ready) {
        issues.push("Restore the legacy checkout configuration before switching.");
      }
      if (candidate.action === "check" && (!operator.configurationComplete || operator.newCheckoutsBlocked)) {
        issues.push("Resolve the current checkout configuration first.");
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
