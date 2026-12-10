import {
  type CheckoutPaymentConfig,
  redirectsToConfiguredStorefront,
} from "@/lib/checkout/payment-config";
import { findRegisteredStorefrontMapping } from "@/lib/payments-service/config";

export const UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE =
  "Checkout is not available for this storefront yet. No payment was taken.";

/**
 * An unregistered storefront has no approved return and cancel URLs of its
 * own, so a configured redirect would send its customer to another store.
 * This depends only on registration and the redirect settings, never on the
 * processing owner: registered stores keep checking out on either path.
 */
export function isUnregisteredStorefrontCheckoutBlocked(
  storefront: { tenantPublicId: string | null | undefined; storefrontPublicId: string },
  config: Pick<CheckoutPaymentConfig, "usesServerChosenCheckoutUrls" | "usesConfiguredReturnBaseUrl">,
) {
  if (!redirectsToConfiguredStorefront(config)) {
    return false;
  }

  return (
    !storefront.tenantPublicId ||
    findRegisteredStorefrontMapping({
      tenantPublicId: storefront.tenantPublicId,
      storefrontPublicId: storefront.storefrontPublicId,
    }) === null
  );
}
