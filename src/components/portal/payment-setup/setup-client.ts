import type { StorefrontSummary } from "@/app/tenants/[tenantId]/channels/online-store/storefront-view";
import type { PaymentPreview, PaymentSetup } from "@/lib/payments-settings/setup";
import type { SetupBasis } from "@/lib/payments-settings/setup-policy";
import type { TenantPaymentSettings } from "@/lib/payments-settings/contract";
import { staffApiFetch } from "@/lib/staff/dev-fetch";
import type { PaymentReadinessSelection } from "../payment-readiness/types";

export type Store = Pick<StorefrontSummary, "publicId" | "internalName" | "primaryHostname">;
export type Selection = PaymentReadinessSelection & { tenantId: string };
export type SetupStatus = "unauthorized" | "unavailable" | "unknown";

export class SetupError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function errorState(error: unknown): SetupStatus {
  if (error instanceof SetupError) {
    if (error.status === 401 || error.status === 403) return "unauthorized";
    if (error.status === 404) return "unknown";
  }
  return "unavailable";
}

async function request<T>(path: string, signal: AbortSignal, method = "GET", body?: unknown): Promise<T> {
  const response = await staffApiFetch(path, {
    signal, cache: "no-store", method, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    const message = response.status === 409 ? "Settings changed. Reload the store before continuing."
      : response.status === 400 ? result?.issues?.[0]?.message ?? result?.error
      : null;
    throw new SetupError(typeof message === "string" && message ? message : "Unable to verify these settings. Please try again.", response.status);
  }
  return result;
}

export async function loadStores(tenantId: string, signal: AbortSignal) {
  const { storefronts } = await request<{ storefronts: StorefrontSummary[] }>(
    "/api/tenants/" + encodeURIComponent(tenantId) + "/storefronts", signal,
  );
  return {
    stores: storefronts.filter(s => s.status !== "archived")
      .map(({ publicId, internalName, primaryHostname }) => ({ publicId, internalName, primaryHostname })),
  };
}

function path(s: Selection) {
  return "/api/tenants/" + encodeURIComponent(s.tenantId) + "/storefronts/" +
    encodeURIComponent(s.storefrontPublicId) + "/payment-settings";
}

/** Never supply the panel with a mixed, stale or contradictory snapshot. */
export function matchesSetup(s: PaymentReadinessSelection, data: PaymentSetup) {
  const { current, publicPreview: preview, draft } = data;
  const { scope, operator, tenant } = current;
  const methods = preview.paymentMethods.available;
  const branches = scope.authorizedBranches;
  const authorized = (id: string) => branches.mode === "any_bound_branch" || branches.locationPublicIds.includes(id);
  if (data.kind !== "setup" || data.storefrontPublicId !== s.storefrontPublicId ||
      scope.tenantPublicId !== s.tenantPublicId || scope.storefrontPublicId !== s.storefrontPublicId ||
      preview.storefrontPublicId !== s.storefrontPublicId || preview.configVersion !== current.configVersion ||
      (draft && draft.configVersion !== current.configVersion + 1) ||
      preview.registration !== operator.registration || !preview.isTest ||
      operator.environment !== "sandbox" || preview.environment !== operator.environment ||
      operator.currency.code !== "AED" || preview.currency.code !== operator.currency.code ||
      preview.currency.exponent !== operator.currency.exponent ||
      (operator.configurationComplete && operator.missingConfiguration.length > 0) ||
      methods.some(m => !tenant.paymentMethods.enabled.includes(m.method) ||
        operator.capabilities.paymentMethods[m.method] !== "enabled")) return false;

  return preview.locations.every(loc => {
    const owner = authorized(loc.locationPublicId) ? operator.processingOwner : "legacy_qos";
    if (loc.processingOwner !== owner) return false;
    if (!loc.checkoutAvailable) return true;
    if (operator.newCheckoutsBlocked ||
        (operator.routeVersion !== undefined && !authorized(loc.locationPublicId))) return false;
    if (loc.processingOwner === "legacy_qos") return operator.legacyCheckoutReturn.ready;
    return operator.registration === "registered" && operator.configurationComplete && operator.pilotEnabled &&
      operator.capabilities.hostedCheckout === "enabled" && methods.some(m => m.isDefault &&
        m.method === preview.paymentMethods.defaultMethod);
  });
}

export async function loadSetup(s: Selection, signal: AbortSignal) {
  const data = await request<PaymentSetup>(path(s) + "/setup", signal);
  if (!matchesSetup(s, data)) throw new SetupError("Inconsistent store settings.", 502);
  return data;
}

export function draftRequest(data: PaymentSetup, locationPublicId: string, tenant: TenantPaymentSettings) {
  const basis: SetupBasis = {
    configVersion: data.current.configVersion,
    routeVersion: data.current.operator.routeVersion ?? null,
    locationPublicId,
  };
  return { expectedDraftRevision: data.draft?.draftRevision ?? 0, basis, tenant };
}

export async function saveDesign(s: Selection, data: ReturnType<typeof draftRequest>, signal: AbortSignal) {
  const { paymentSettings } = await request<{ paymentSettings: Pick<PaymentSetup, "current" | "draft" | "storefrontPublicId"> }>(
    path(s) + "/draft", signal, "PUT", data,
  );
  if (paymentSettings.storefrontPublicId !== s.storefrontPublicId ||
      paymentSettings.current.scope.tenantPublicId !== s.tenantPublicId ||
      paymentSettings.current.scope.storefrontPublicId !== s.storefrontPublicId ||
      paymentSettings.draft?.draftRevision !== data.expectedDraftRevision + 1 ||
      paymentSettings.draft.configVersion !== data.basis.configVersion + 1) {
    throw new SetupError("Reload to verify the saved draft.", 409);
  }
}

export async function checkDesign(
  s: Selection,
  data: ReturnType<typeof draftRequest> & { action: PaymentPreview["action"]; returnUrl: string; cancelUrl: string },
  signal: AbortSignal,
) {
  const result = await request<PaymentPreview>(path(s) + "/setup", signal, "POST", data);
  if (result.kind !== "preview" || result.tenantPublicId !== s.tenantPublicId ||
      result.storefrontPublicId !== s.storefrontPublicId || result.manifest.storefrontPublicId !== s.storefrontPublicId ||
      result.configVersion !== data.basis.configVersion || result.manifest.configVersion !== data.basis.configVersion + 1 ||
      result.routeVersion !== data.basis.routeVersion || result.locationPublicId !== data.basis.locationPublicId ||
      result.expectedDraftRevision !== data.expectedDraftRevision || result.action !== data.action) {
    throw new SetupError("Reload the selected store before checking this draft.", 409);
  }
  return result;
}
