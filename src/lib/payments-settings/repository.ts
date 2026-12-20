import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import type { DbClient } from "@/db/client";
import {
  locations,
  storefrontLocations,
  storefrontPaymentSettings,
  storefrontReleases,
  storefronts,
  tenants,
} from "@/db/schema";
import { recordTenantAuditEventInTx } from "@/lib/audit/tenant-audit";
import type { EnvSource } from "@/lib/env";
import {
  DEFAULT_CONFIG_VERSION,
  defaultTenantPaymentSettings,
  normalizeStoredTenantPaymentSettings,
  PAYMENT_SETTINGS_SCHEMA_VERSION,
  PaymentSettingsValidationError,
  PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSION,
  SUPPORTED_PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSIONS,
  toPublicStorefrontPaymentSettings,
  validateTenantPaymentSettings,
  type OperatorPaymentSettings,
  type PaymentSettingsScope,
  type PublicStorefrontPaymentSettings,
  type TenantPaymentSettings,
  type TenantPaymentSettingsDocument,
} from "@/lib/payments-settings/contract";
import { boundBranches, lockRouting, readOperatorBinding } from "@/lib/payments-settings/routing";
import { assertSetupBasis, setupBasis } from "./setup-policy";
import { requireActiveStaffMembership, requireAdministratorMembership } from "@/lib/staff/auth";
import {
  assertCallerStorefrontMatchesDeploymentBinding,
  resolveBoundStorefrontDeployment,
} from "@/lib/storefront/storefront-deployment-binding";
import { normalizePersistedStorefrontTheme } from "@/lib/storefront/storefront-theme-schema";
import { StorefrontConflictError, StorefrontError } from "@/lib/storefront/storefronts";
import { withTenantContext, type DbTransaction } from "@/lib/tenant/context";
import { assertTenantActive } from "@/lib/tenant/tenant-status";

type SettingsRow = typeof storefrontPaymentSettings.$inferSelect;

type StorefrontScope = {
  tenantPublicId: string;
  storefrontId: string;
  storefrontPublicId: string;
  activeReleaseId: string | null;
};

export type StorefrontPaymentSettingsDraftView = {
  configVersion: number;
  draftRevision: number;
  tenant: TenantPaymentSettings;
  savedBySubject: string;
  updatedAt: string;
};

export type StorefrontPaymentSettingsAdminView = {
  storefrontPublicId: string;
  /** The settings customers see now: the latest published version, or the defaults. */
  current: TenantPaymentSettingsDocument;
  draft: StorefrontPaymentSettingsDraftView | null;
  /** Tenant administrators edit `tenant` only; `operator` is read-only. */
  editableSections: ["tenant"];
  publicPreview: PublicStorefrontPaymentSettings;
};

export async function loadStorefrontScope(
  tx: DbTransaction,
  tenantId: string,
  storefrontPublicId: string,
  lock: boolean | "share" = false,
): Promise<StorefrontScope> {
  const [tenant] = await tx
    .select({ publicId: tenants.publicId })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const query = tx
    .select({
      id: storefronts.id,
      publicId: storefronts.publicId,
      activeReleaseId: storefronts.activeReleaseId,
    })
    .from(storefronts)
    .where(and(eq(storefronts.tenantId, tenantId), eq(storefronts.publicId, storefrontPublicId)))
    .limit(1);
  const [storefront] = lock ? await query.for(lock === "share" ? "share" : "update") : await query;

  if (!tenant || !storefront) {
    throw new StorefrontError("Storefront not found.", 404);
  }

  return {
    tenantPublicId: tenant.publicId,
    storefrontId: storefront.id,
    storefrontPublicId: storefront.publicId,
    activeReleaseId: storefront.activeReleaseId,
  };
}

export async function loadSettingsRows(tx: DbTransaction, tenantId: string, storefrontId: string) {
  const [published] = await tx
    .select()
    .from(storefrontPaymentSettings)
    .where(
      and(
        eq(storefrontPaymentSettings.tenantId, tenantId),
        eq(storefrontPaymentSettings.storefrontId, storefrontId),
        eq(storefrontPaymentSettings.state, "published"),
      ),
    )
    .orderBy(desc(storefrontPaymentSettings.configVersion))
    .limit(1);

  const [draft] = await tx
    .select()
    .from(storefrontPaymentSettings)
    .where(
      and(
        eq(storefrontPaymentSettings.tenantId, tenantId),
        eq(storefrontPaymentSettings.storefrontId, storefrontId),
        eq(storefrontPaymentSettings.state, "draft"),
      ),
    )
    .limit(1);

  return { published: published ?? null, draft: draft ?? null };
}

export async function loadPublicContext(tx: DbTransaction, tenantId: string, scope: StorefrontScope) {
  const bound = await tx
    .select({ publicId: locations.publicId })
    .from(storefrontLocations)
    .innerJoin(
      locations,
      and(eq(locations.tenantId, storefrontLocations.tenantId), eq(locations.id, storefrontLocations.locationId)),
    )
    .where(
      and(
        eq(storefrontLocations.tenantId, tenantId),
        eq(storefrontLocations.storefrontId, scope.storefrontId),
      ),
    )
    .orderBy(locations.publicId);

  let theme = null;
  if (scope.activeReleaseId) {
    const [release] = await tx
      .select({ payload: storefrontReleases.payload })
      .from(storefrontReleases)
      .where(and(eq(storefrontReleases.tenantId, tenantId), eq(storefrontReleases.id, scope.activeReleaseId)))
      .limit(1);
    theme = normalizePersistedStorefrontTheme(release?.payload.theme);
  }

  return { boundLocationPublicIds: bound.map((row) => row.publicId), theme };
}

function buildDocument(
  binding: { scope: PaymentSettingsScope; operator: OperatorPaymentSettings },
  scope: StorefrontScope,
  row: SettingsRow | null,
): TenantPaymentSettingsDocument {
  return {
    schemaVersion: PAYMENT_SETTINGS_SCHEMA_VERSION,
    configVersion: row?.configVersion ?? DEFAULT_CONFIG_VERSION,
    state: row ? (row.state as "draft" | "published") : "default",
    scope: {
      ...binding.scope,
      tenantPublicId: scope.tenantPublicId,
      storefrontPublicId: scope.storefrontPublicId,
    },
    operator: binding.operator,
    tenant: row
      ? normalizeStoredTenantPaymentSettings(row.settings, binding.operator.capabilities)
      : defaultTenantPaymentSettings(),
  };
}

function toDraftView(row: SettingsRow, document: TenantPaymentSettingsDocument): StorefrontPaymentSettingsDraftView {
  return {
    configVersion: row.configVersion,
    draftRevision: row.draftRevision,
    tenant: document.tenant,
    savedBySubject: row.savedBySubject,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function buildAdminView(
  tx: DbTransaction,
  tenantId: string,
  scope: StorefrontScope,
  env: EnvSource,
  snapshot?: {
    rows: Awaited<ReturnType<typeof loadSettingsRows>>;
    context: Awaited<ReturnType<typeof loadPublicContext>>;
  },
): Promise<StorefrontPaymentSettingsAdminView> {
  const binding = await readOperatorBinding(tx, tenantId, scope, env);
  const rows = snapshot?.rows ?? await loadSettingsRows(tx, tenantId, scope.storefrontId);
  const current = buildDocument(binding, scope, rows.published);
  const context = snapshot?.context ?? await loadPublicContext(tx, tenantId, scope);

  return {
    storefrontPublicId: scope.storefrontPublicId,
    current,
    draft: rows.draft ? toDraftView(rows.draft, buildDocument(binding, scope, rows.draft)) : null,
    editableSections: ["tenant"],
    publicPreview: toPublicStorefrontPaymentSettings(current, context),
  };
}

export async function getStorefrontPaymentSettingsForStaff(
  db: DbClient,
  tenantId: string,
  subject: string,
  storefrontPublicId: string,
  env: EnvSource = process.env,
) {
  await requireActiveStaffMembership(db, tenantId, subject);
  return withTenantContext(db, tenantId, async (tx) => {
    const scope = await loadStorefrontScope(tx, tenantId, storefrontPublicId);
    return buildAdminView(tx, tenantId, scope, env);
  });
}

function parseStrictBody<T extends z.ZodRawShape>(shape: T, body: unknown, message: string) {
  const parsed = z.strictObject(shape).safeParse(body);
  if (parsed.success) {
    return parsed.data;
  }

  const issues = parsed.error.issues.map((issue) =>
    issue.code === "unrecognized_keys"
      ? { field: issue.keys[0], message: `${issue.keys.join(", ")} cannot be set here.` }
      : { field: issue.path.map(String).join(".") || "body", message: issue.message },
  );
  throw new PaymentSettingsValidationError(message, issues[0]?.field, issues);
}

const saveDraftShape = {
  // Additive for existing v1 clients. The setup screen always supplies all three pins.
  basis: setupBasis.optional(),
  expectedDraftRevision: z.number().int().min(0),
  tenant: z.unknown(),
};

const publishShape = {
  basis: setupBasis.optional(),
  expectedConfigVersion: z.number().int().positive(),
  expectedDraftRevision: z.number().int().positive(),
};

/**
 * Saves the tenant-editable section as the storefront's single draft. The
 * path decides the tenant and storefront; a body that names a tenant, a
 * storefront or any operator field is refused.
 */
export async function saveStorefrontPaymentSettingsDraftAsAdministrator(
  db: DbClient,
  tenantId: string,
  subject: string,
  storefrontPublicId: string,
  body: unknown,
  env: EnvSource = process.env,
) {
  await requireAdministratorMembership(db, tenantId, subject);
  const input = parseStrictBody(saveDraftShape, body, "Send the draft revision, tenant settings and optional setup basis.");

  return withTenantContext(db, tenantId, async (tx) => {
    const scope = await loadStorefrontScope(tx, tenantId, storefrontPublicId, true);
    if (input.basis) await lockRouting(tx, scope.storefrontId, false);
    const binding = await readOperatorBinding(tx, tenantId, scope, env);
    const rows = await loadSettingsRows(tx, tenantId, scope.storefrontId);

    if (input.basis) {
      assertSetupBasis(input.basis, binding.scope, binding.operator,
        rows.published?.configVersion ?? DEFAULT_CONFIG_VERSION,
        await boundBranches(tx, tenantId, scope.storefrontId));
    }
    const tenantSettings = validateTenantPaymentSettings(input.tenant, binding.operator.capabilities);
    const currentRevision = rows.draft?.draftRevision ?? 0;
    if (input.expectedDraftRevision !== currentRevision) {
      throw new StorefrontConflictError(
        "Payment settings draft has changed since it was loaded.",
        "expectedDraftRevision",
      );
    }

    let saved: SettingsRow;
    if (rows.draft) {
      [saved] = await tx
        .update(storefrontPaymentSettings)
        .set({
          settings: tenantSettings,
          draftRevision: rows.draft.draftRevision + 1,
          savedBySubject: subject,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(storefrontPaymentSettings.tenantId, tenantId),
            eq(storefrontPaymentSettings.id, rows.draft.id),
            eq(storefrontPaymentSettings.state, "draft"),
          ),
        )
        .returning();
    } else {
      [saved] = await tx
        .insert(storefrontPaymentSettings)
        .values({
          tenantId,
          storefrontId: scope.storefrontId,
          configVersion: (rows.published?.configVersion ?? DEFAULT_CONFIG_VERSION) + 1,
          state: "draft",
          schemaVersion: PAYMENT_SETTINGS_SCHEMA_VERSION,
          settings: tenantSettings,
          savedBySubject: subject,
        })
        .returning();
    }

    await recordTenantAuditEventInTx(tx, {
      tenantId,
      actorSubject: subject,
      actorClass: "staff_administrator",
      action: "storefront.payment_settings.draft_save",
      entityType: "storefront",
      entityPublicId: scope.storefrontPublicId,
      entityVersion: saved.configVersion,
      changeSummary: summarizeTenantSettings(saved.configVersion, saved.draftRevision, tenantSettings),
    });

    return buildAdminView(tx, tenantId, scope, env);
  });
}

/**
 * Publishes the draft as an immutable config_version. Public reads switch to
 * it immediately; earlier published versions stay for audit and pinning.
 */
export async function publishStorefrontPaymentSettingsAsAdministrator(
  db: DbClient,
  tenantId: string,
  subject: string,
  storefrontPublicId: string,
  body: unknown,
  env: EnvSource = process.env,
) {
  await requireAdministratorMembership(db, tenantId, subject);
  const input = parseStrictBody(
    publishShape,
    body,
    "Send expectedConfigVersion and expectedDraftRevision with an optional setup basis.",
  );

  return withTenantContext(db, tenantId, async (tx) => {
    const scope = await loadStorefrontScope(tx, tenantId, storefrontPublicId, true);
    if (input.basis) await lockRouting(tx, scope.storefrontId, false);
    const binding = await readOperatorBinding(tx, tenantId, scope, env);
    const { draft, published } = await loadSettingsRows(tx, tenantId, scope.storefrontId);
    if (input.basis) {
      assertSetupBasis(input.basis, binding.scope, binding.operator,
        published?.configVersion ?? DEFAULT_CONFIG_VERSION,
        await boundBranches(tx, tenantId, scope.storefrontId));
    }

    if (
      !draft ||
      draft.configVersion !== input.expectedConfigVersion ||
      draft.draftRevision !== input.expectedDraftRevision
    ) {
      throw new StorefrontConflictError(
        "Payment settings draft has changed since it was loaded.",
        "expectedDraftRevision",
      );
    }

    // Capabilities can change after a draft was saved; publish only what is still valid.
    const tenantSettings = validateTenantPaymentSettings(draft.settings, binding.operator.capabilities);

    await tx
      .update(storefrontPaymentSettings)
      .set({
        state: "published",
        publishedBySubject: subject,
        publishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(storefrontPaymentSettings.tenantId, tenantId),
          eq(storefrontPaymentSettings.id, draft.id),
          eq(storefrontPaymentSettings.state, "draft"),
        ),
      );

    await recordTenantAuditEventInTx(tx, {
      tenantId,
      actorSubject: subject,
      actorClass: "staff_administrator",
      action: "storefront.payment_settings.publish",
      entityType: "storefront",
      entityPublicId: scope.storefrontPublicId,
      entityVersion: draft.configVersion,
      changeSummary: summarizeTenantSettings(draft.configVersion, draft.draftRevision, tenantSettings),
    });

    return buildAdminView(tx, tenantId, scope, env);
  });
}

function summarizeTenantSettings(
  configVersion: number,
  draftRevision: number,
  settings: TenantPaymentSettings,
) {
  return {
    configVersion,
    draftRevision,
    paymentMethods: settings.paymentMethods,
    copyOverrideKeys: Object.keys(settings.checkoutCopy.overrides).sort(),
    branding: settings.branding,
  };
}

export function parsePublicPaymentSettingsContractVersion(value: string | null) {
  if (value === null || value.trim() === "") {
    throw new PaymentSettingsValidationError(
      "contractVersion query parameter is required.",
      "contractVersion",
    );
  }

  const parsed = Number(value);
  if (
    !SUPPORTED_PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSIONS.includes(
      parsed as (typeof SUPPORTED_PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSIONS)[number],
    )
  ) {
    throw new PaymentSettingsValidationError(
      `Unsupported payment settings contract version ${value}.`,
      "contractVersion",
      [],
      406,
    );
  }

  return PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSION;
}

/**
 * The public read is keyed by storefront only. The tenant comes from the
 * storefront row and the operator section from the server-side mapping, so no
 * caller input can select another tenant's merchant.
 */
export async function resolvePublicStorefrontPaymentSettings(
  db: DbClient,
  storefrontPublicId: string,
  contractVersionInput: string | null,
  env: EnvSource = process.env,
): Promise<PublicStorefrontPaymentSettings> {
  parsePublicPaymentSettingsContractVersion(contractVersionInput);

  const deployment = await resolveBoundStorefrontDeployment(db);
  if (deployment) {
    assertCallerStorefrontMatchesDeploymentBinding(storefrontPublicId, deployment);
  }

  const matches = await db
    .select({ tenantId: storefronts.tenantId, status: storefronts.status })
    .from(storefronts)
    .where(eq(storefronts.publicId, storefrontPublicId))
    .limit(2);
  const storefront = matches.length === 1 ? matches[0] : null;

  if (!storefront || storefront.status === "archived") {
    throw new StorefrontError("Storefront not found.", 404);
  }

  return withTenantContext(db, storefront.tenantId, async (tx) => {
    await assertTenantActive(tx, storefront.tenantId);
    const scope = await loadStorefrontScope(tx, storefront.tenantId, storefrontPublicId);
    const binding = await readOperatorBinding(tx, storefront.tenantId, scope, env);
    const { published } = await loadSettingsRows(tx, storefront.tenantId, scope.storefrontId);
    const context = await loadPublicContext(tx, storefront.tenantId, scope);
    return toPublicStorefrontPaymentSettings(buildDocument(binding, scope, published), context);
  });
}

export function publicPaymentSettingsCacheControl() {
  return {
    "Cache-Control": "public, max-age=60, stale-while-revalidate=60",
  };
}
