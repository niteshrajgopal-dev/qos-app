import type { EnvSource } from "@/lib/env";
import {
  findRegisteredStorefrontMapping,
  PaymentsServiceConfigError,
  readStorefrontReturnUrls,
} from "@/lib/payments-service/config";

/** Stripe replaces this template in `success_url` with the Checkout Session ID. */
export const STRIPE_CHECKOUT_SESSION_PLACEHOLDER = "{CHECKOUT_SESSION_ID}";

export class LegacyRedirectUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegacyRedirectUnavailableError";
  }
}

/**
 * Storefront success pages resolve a legacy payment from `session_id`. The
 * placeholder is appended verbatim: URL encoding the braces would stop Stripe
 * from substituting it.
 */
export function withStripeSessionPlaceholder(url: string) {
  if (url.includes(STRIPE_CHECKOUT_SESSION_PLACEHOLDER)) {
    return url;
  }
  return `${url}${url.includes("?") ? "&" : "?"}session_id=${STRIPE_CHECKOUT_SESSION_PLACEHOLDER}`;
}

/**
 * Return and cancel URLs for a new legacy QOS Stripe checkout. Stores mapped
 * to their own URLs use them; every other storefront keeps the server-wide
 * redirect it uses today. Throws when a store's own URLs are missing or
 * unsafe, so the caller can refuse before saving an attempt.
 */
export function resolveLegacyCheckoutRedirect(
  storefront: { tenantPublicId: string | null | undefined; storefrontPublicId: string },
  serverWide: { returnUrl: string; cancelUrl: string },
  source: EnvSource = process.env,
): { returnUrl: string; cancelUrl: string } {
  const mapping = storefront.tenantPublicId
    ? findRegisteredStorefrontMapping({
        tenantPublicId: storefront.tenantPublicId,
        storefrontPublicId: storefront.storefrontPublicId,
      })
    : null;

  if (mapping?.legacyRedirect !== "storefront_urls") {
    return serverWide;
  }

  let urls;
  try {
    urls = readStorefrontReturnUrls(mapping.key, source);
  } catch (error) {
    if (error instanceof PaymentsServiceConfigError) {
      throw new LegacyRedirectUnavailableError(error.message);
    }
    throw error;
  }

  if (new URL(urls.returnUrl).hash || new URL(urls.cancelUrl).hash) {
    throw new LegacyRedirectUnavailableError(
      `${mapping.env.returnUrl} and ${mapping.env.cancelUrl} must not contain a fragment.`,
    );
  }

  return { returnUrl: withStripeSessionPlaceholder(urls.returnUrl), cancelUrl: urls.cancelUrl };
}

export function isLegacyCheckoutRedirectReady(
  storefront: { tenantPublicId: string | null | undefined; storefrontPublicId: string },
  source: EnvSource = process.env,
) {
  try {
    resolveLegacyCheckoutRedirect(storefront, { returnUrl: "", cancelUrl: "" }, source);
    return true;
  } catch (error) {
    if (error instanceof LegacyRedirectUnavailableError) {
      return false;
    }
    throw error;
  }
}
