import type { EnvSource } from "@/lib/env";
import {
  QUOTES_STOREFRONT_PUBLIC_ID,
  QUOTES_TENANT_PUBLIC_ID,
} from "@/lib/seed/constants";

export type PaymentsMerchantKey = "quotes" | "azur";

export const PAYMENTS_MERCHANT_KEYS: readonly PaymentsMerchantKey[] = ["quotes", "azur"];

export type PaymentsMerchantMapping = {
  key: PaymentsMerchantKey;
  tenantPublicId: string;
  storefrontPublicId: string;
  /** Null permits any branch already bound to the storefront. */
  locationPublicIds: readonly string[] | null;
  /**
   * Where legacy QOS Stripe checkouts return. `server_checkout_urls` keeps the
   * server-wide STRIPE_CHECKOUT_* URLs (they are the Quotes storefront's);
   * `storefront_urls` uses this store's own return and cancel URLs.
   */
  legacyRedirect: "server_checkout_urls" | "storefront_urls";
  env: {
    pilotFlag: string;
    merchantReference: string;
    eventMerchantId: string;
    returnUrl: string;
    cancelUrl: string;
  };
};

function envNames(prefix: "QUOTES" | "AZUR") {
  return {
    pilotFlag: `PAYMENTS_PILOT_${prefix}_ENABLED`,
    merchantReference: `PAYMENTS_${prefix}_MERCHANT_REFERENCE`,
    eventMerchantId: `PAYMENTS_${prefix}_EVENT_MERCHANT_ID`,
    returnUrl: `PAYMENTS_${prefix}_RETURN_URL`,
    cancelUrl: `PAYMENTS_${prefix}_CANCEL_URL`,
  };
}

export const PAYMENTS_MERCHANT_MAPPINGS: Readonly<
  Record<PaymentsMerchantKey, PaymentsMerchantMapping>
> = Object.freeze({
  quotes: Object.freeze({
    key: "quotes",
    tenantPublicId: QUOTES_TENANT_PUBLIC_ID,
    storefrontPublicId: QUOTES_STOREFRONT_PUBLIC_ID,
    locationPublicIds: null,
    legacyRedirect: "server_checkout_urls",
    env: envNames("QUOTES"),
  }),
  azur: Object.freeze({
    key: "azur",
    tenantPublicId: "ten_azur-caf_4a4b1b59",
    storefrontPublicId: "stf_azur_08f83237",
    locationPublicIds: Object.freeze(["loc_al-warqaa_a8e66638"]),
    legacyRedirect: "storefront_urls",
    env: envNames("AZUR"),
  }),
});

/**
 * One Payments event destination serves the whole QOS application, so one
 * destination signing key verifies every store's events. The store is chosen
 * afterwards from the signed merchant_id.
 */
export const PAYMENTS_EVENT_SIGNING_SECRET_ENV = "PAYMENTS_SERVICE_EVENT_SIGNING_SECRET";

export class PaymentsServiceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaymentsServiceConfigError";
  }
}

export type PaymentsServiceApiConfig = {
  mode: "sandbox";
  baseUrl: string;
  tokenScope: string;
  applicationId: string;
  allowedRedirectHosts: readonly string[];
  requestTimeoutMs: number;
};

export type PaymentsMerchantRuntime = {
  mapping: PaymentsMerchantMapping;
  merchantReference: string;
  eventMerchantId: string;
  returnUrl: string;
  cancelUrl: string;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function read(source: EnvSource, name: string) {
  return source[name]?.trim() || undefined;
}

export function isPaymentsPilotEnabled(
  key: PaymentsMerchantKey,
  source: EnvSource = process.env,
) {
  return read(source, PAYMENTS_MERCHANT_MAPPINGS[key].env.pilotFlag) === "true";
}

function parseHttpsOrigin(value: string, name: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PaymentsServiceConfigError(`${name} must be an absolute HTTPS URL.`);
  }

  const isLocalTest =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if ((url.protocol !== "https:" && !isLocalTest) || url.username || url.password) {
    throw new PaymentsServiceConfigError(`${name} must be an absolute HTTPS URL.`);
  }

  return url;
}

/**
 * Only the sandbox path exists. Any other mode, including live, is rejected so
 * no configuration can route real money through the pilot.
 */
export function readPaymentsServiceApiConfig(
  source: EnvSource = process.env,
): PaymentsServiceApiConfig {
  const mode = read(source, "PAYMENTS_SERVICE_MODE");
  if (mode !== "sandbox") {
    throw new PaymentsServiceConfigError(
      "PAYMENTS_SERVICE_MODE must be sandbox. Live Payments processing is not permitted.",
    );
  }

  const baseUrlValue = read(source, "PAYMENTS_SERVICE_BASE_URL");
  if (!baseUrlValue) {
    throw new PaymentsServiceConfigError("PAYMENTS_SERVICE_BASE_URL is required.");
  }
  const baseUrl = parseHttpsOrigin(baseUrlValue, "PAYMENTS_SERVICE_BASE_URL");
  if (baseUrl.pathname !== "/" || baseUrl.search || baseUrl.hash) {
    throw new PaymentsServiceConfigError(
      "PAYMENTS_SERVICE_BASE_URL must be an origin without a path.",
    );
  }

  const tokenScope = read(source, "PAYMENTS_SERVICE_TOKEN_SCOPE");
  if (!tokenScope || !tokenScope.endsWith("/.default")) {
    throw new PaymentsServiceConfigError(
      "PAYMENTS_SERVICE_TOKEN_SCOPE must be the Payments API Application ID URI followed by /.default.",
    );
  }

  const applicationId = read(source, "PAYMENTS_SERVICE_APPLICATION_ID")?.toLowerCase();
  if (!applicationId || !UUID_PATTERN.test(applicationId)) {
    throw new PaymentsServiceConfigError(
      "PAYMENTS_SERVICE_APPLICATION_ID must be the QOS application UUID registered in Payments.",
    );
  }

  return {
    mode: "sandbox",
    baseUrl: baseUrl.origin,
    tokenScope,
    applicationId,
    allowedRedirectHosts: readAllowedRedirectHosts(source),
    requestTimeoutMs: 8_000,
  };
}

export function readAllowedRedirectHosts(source: EnvSource = process.env): string[] {
  return (read(source, "PAYMENTS_SERVICE_ALLOWED_REDIRECT_HOSTS") ?? "checkout.stripe.com")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
}

/** The store's own return and cancel URLs, set by the operator on the API container. */
export function readStorefrontReturnUrls(
  key: PaymentsMerchantKey,
  source: EnvSource = process.env,
): { returnUrl: string; cancelUrl: string } {
  const mapping = PAYMENTS_MERCHANT_MAPPINGS[key];
  const returnUrl = read(source, mapping.env.returnUrl);
  const cancelUrl = read(source, mapping.env.cancelUrl);
  if (!returnUrl || !cancelUrl) {
    throw new PaymentsServiceConfigError(
      `${mapping.env.returnUrl} and ${mapping.env.cancelUrl} are required.`,
    );
  }

  const parsedReturn = parseHttpsOrigin(returnUrl, mapping.env.returnUrl);
  const parsedCancel = parseHttpsOrigin(cancelUrl, mapping.env.cancelUrl);
  if (parsedReturn.origin !== parsedCancel.origin) {
    throw new PaymentsServiceConfigError(
      `${mapping.env.returnUrl} and ${mapping.env.cancelUrl} must share the storefront origin.`,
    );
  }

  return { returnUrl, cancelUrl };
}

export function readPaymentsMerchantRuntime(
  key: PaymentsMerchantKey,
  source: EnvSource = process.env,
): PaymentsMerchantRuntime {
  const mapping = PAYMENTS_MERCHANT_MAPPINGS[key];
  const merchantReference = read(source, mapping.env.merchantReference);
  if (!merchantReference || merchantReference.length > 128) {
    throw new PaymentsServiceConfigError(
      `${mapping.env.merchantReference} is required (1-128 characters).`,
    );
  }

  const { returnUrl, cancelUrl } = readStorefrontReturnUrls(key, source);

  // Events carry the Payments merchant UUID, not the external reference sent at create.
  const eventMerchantId = read(source, mapping.env.eventMerchantId)?.toLowerCase();
  if (!eventMerchantId || !UUID_PATTERN.test(eventMerchantId)) {
    throw new PaymentsServiceConfigError(
      `${mapping.env.eventMerchantId} must be the Payments merchant UUID for this store.`,
    );
  }

  return {
    mapping,
    merchantReference,
    eventMerchantId,
    returnUrl,
    cancelUrl,
  };
}

/**
 * Maps the Payments merchant UUID from a verified event to its QOS store using
 * each store's PAYMENTS_<STORE>_EVENT_MERCHANT_ID. This does not depend on the
 * pilot flag, so a store that has been rolled back still receives events for
 * its existing payments. Returns null for a merchant no store is mapped to.
 */
export function findMerchantKeyByEventMerchantId(
  eventMerchantId: string,
  source: EnvSource = process.env,
): PaymentsMerchantKey | null {
  const configured = PAYMENTS_MERCHANT_KEYS.map((key) => ({
    key,
    id: read(source, PAYMENTS_MERCHANT_MAPPINGS[key].env.eventMerchantId)?.toLowerCase(),
  })).filter((entry): entry is { key: PaymentsMerchantKey; id: string } =>
    Boolean(entry.id && UUID_PATTERN.test(entry.id)),
  );

  if (new Set(configured.map((entry) => entry.id)).size !== configured.length) {
    throw new PaymentsServiceConfigError(
      "Each store's PAYMENTS_<STORE>_EVENT_MERCHANT_ID must be a different Payments merchant.",
    );
  }

  return configured.find((entry) => entry.id === eventMerchantId)?.key ?? null;
}

export function findMerchantMappingByTenant(
  tenantPublicId: string,
): PaymentsMerchantMapping | null {
  return (
    PAYMENTS_MERCHANT_KEYS.map((key) => PAYMENTS_MERCHANT_MAPPINGS[key]).find(
      (mapping) => mapping.tenantPublicId === tenantPublicId,
    ) ?? null
  );
}

/**
 * Selects the Payments-service merchant for a new logical obligation. Returns
 * null, meaning the attempt stays on the legacy QOS Stripe path, unless the
 * store's pilot flag is on and the tenant, storefront and branch all match the
 * server-side mapping.
 */
/**
 * A storefront is registered only when both its tenant and its storefront
 * match a mapping entry; a storefront ID reused by another tenant is not.
 * Registered storefronts are the ones with approved return and cancel URLs of
 * their own.
 */
export function findRegisteredStorefrontMapping(input: {
  tenantPublicId: string;
  storefrontPublicId: string;
}): PaymentsMerchantMapping | null {
  const mapping = findMerchantMappingByTenant(input.tenantPublicId);
  return mapping && mapping.storefrontPublicId === input.storefrontPublicId ? mapping : null;
}

export function selectPilotMerchantForCheckout(
  input: {
    tenantPublicId: string;
    storefrontPublicId: string;
    locationPublicId: string;
  },
  source: EnvSource = process.env,
): PaymentsMerchantMapping | null {
  const mapping = findRegisteredStorefrontMapping(input);
  if (!mapping || !isPaymentsPilotEnabled(mapping.key, source)) {
    return null;
  }

  if (
    mapping.locationPublicIds !== null &&
    !mapping.locationPublicIds.includes(input.locationPublicId)
  ) {
    return null;
  }

  return mapping;
}
