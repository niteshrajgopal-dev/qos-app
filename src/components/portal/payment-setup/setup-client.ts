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

async function request<T>(path: string, signal: AbortSignal, method = "GET", body?: unknown, headers?: HeadersInit): Promise<T> {
  const response = await staffApiFetch(path, {
    signal, cache: "no-store", method, headers, body: body === undefined ? undefined : JSON.stringify(body),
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

type Snapshot = Pick<PaymentSetup, "current" | "draft" | "storefrontPublicId" | "publicPreview">;

/** Never supply the panel with a mixed, stale or contradictory snapshot. */
export function matchesSetup(s: PaymentReadinessSelection, data: Snapshot & { kind: string }) {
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

export function draftRequest(data: Pick<PaymentSetup, "current" | "draft">, locationPublicId: string, tenant: TenantPaymentSettings) {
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

/** The editor can only review card checkout, branding and two English copy fields. */
export function reviewableDesign(tenant: TenantPaymentSettings) {
  const { enabled, defaultMethod } = tenant.paymentMethods;
  return enabled.length === 1 && enabled[0] === "card" && defaultMethod === "card" &&
    Object.entries(tenant.checkoutCopy.overrides).every(([key, value]) =>
      (key === "action.continueToPayment" || key === "status.succeeded.title") && value?.ar === undefined);
}

export async function publishDesign(s: Selection, data: Snapshot & { kind: string }, location: string, signal: AbortSignal) {
  const { draft } = data;
  if (!draft || !matchesSetup(s, data) || !reviewableDesign(draft.tenant) || !reviewableDesign(data.current.tenant)) {
    throw new SetupError("Reload and review the saved design before publishing.", 409);
  }
  const { basis, expectedDraftRevision } = draftRequest(data, location, draft.tenant);
  try {
    const { paymentSettings: result } = await request<{
      paymentSettings: Snapshot;
    }>(
      path(s) + "/publish", signal, "POST", { basis, expectedDraftRevision, expectedConfigVersion: draft.configVersion },
    );
    if (result.draft === null && result.current.state === "published" &&
        result.current.configVersion === draft.configVersion &&
        (result.current.operator.routeVersion ?? null) === basis.routeVersion &&
        matchesSetup(s, { ...result, kind: "setup" })) return;
  } catch (error) {
    if (error instanceof SetupError && [400, 401, 403, 404, 409].includes(error.status)) throw error;
  }
  // A lost response can follow a committed write. Force a fresh read before another attempt.
  throw new SetupError("Publication could not be confirmed. Reload the store to check the published version.", 409);
}

export async function checkServiceAccess(s: Selection, data: Pick<PaymentSetup, "current">, signal: AbortSignal, probe = false) {
  const result = await request<{
    tenantPublicId: string; storefrontPublicId: string; routeVersion: number | null;
    access: import("@/lib/payments-service/client").ManifestAccess;
    merchantCard: import("@/lib/payments-service/client").MerchantCardAccess;
    stripeRead?: import("@/lib/payments-service/client").StripeRead;
  }>(path(s) + "/setup/access", signal, "POST", undefined,
    probe ? { "X-QOS-Stripe-Read": String(data.current.operator.routeVersion ?? null) } : undefined);
  if (result.tenantPublicId !== s.tenantPublicId || result.storefrontPublicId !== s.storefrontPublicId ||
      result.routeVersion !== (data.current.operator.routeVersion ?? null) ||
      (probe ? !result.stripeRead || !["verified", "unverified", "denied", "unavailable"].includes(result.stripeRead)
        : result.stripeRead !== undefined) ||
      (result.stripeRead && result.stripeRead !== "unavailable" && result.merchantCard !== "enabled") ||
      !["enabled", "disabled", "denied", "unavailable"].includes(result.merchantCard) ||
      (result.access !== "supported" && result.merchantCard !== "unavailable") ||
      !["supported", "incompatible", "denied", "unavailable"].includes(result.access)) {
    throw new SetupError("Reload the store before checking service access.", 409);
  }
  return { access: result.access, merchantCard: result.merchantCard, stripeRead: result.stripeRead };
}

export type RouteReceipt = { routeVersion: number; processingOwner: "legacy_qos" | "payments_service" };
export type SaveResult = boolean | number | RouteReceipt;

export async function applyRoute(
  s: Selection,
  input: { basis: SetupBasis; expectedDraftRevision: number; action: "activate" | "rollback"; approvalId: string },
  signal: AbortSignal,
) {
  if (!input.basis.routeVersion) throw new SetupError("Reload the published payment route.", 409);
  try {
    const result = await request<RouteReceipt & PaymentReadinessSelection>(
      path(s) + "/setup/switch", signal, "POST", input, { "X-QOS-Route-Confirmation": "new-orders" },
    );
    if (result.tenantPublicId === s.tenantPublicId && result.storefrontPublicId === s.storefrontPublicId &&
        result.routeVersion === input.basis.routeVersion + 1 &&
        result.processingOwner === (input.action === "activate" ? "payments_service" : "legacy_qos")) {
      return result.routeVersion;
    }
  } catch (error) {
    if (error instanceof SetupError && [400, 401, 403, 404, 409].includes(error.status)) throw error;
  }
  throw new SetupError("Route change unconfirmed. Reload the store and check the route version before continuing.", 409);
}
