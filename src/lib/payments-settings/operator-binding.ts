import {
  CheckoutPaymentConfigError,
  readCheckoutPaymentConfig,
} from "@/lib/checkout/payment-config";
import { isLegacyCheckoutRedirectReady } from "@/lib/checkout/legacy-redirect";
import { isUnregisteredStorefrontCheckoutBlocked } from "@/lib/checkout/storefront-registration";
import type { EnvSource } from "@/lib/env";
import {
  findRegisteredStorefrontMapping,
  isPaymentsPilotEnabled,
  PaymentsServiceConfigError,
  readAllowedRedirectHosts,
  readPaymentsMerchantRuntime,
  readPaymentsServiceApiConfig,
} from "@/lib/payments-service/config";
import type {
  OperatorPaymentSettings,
  PaymentCapabilities,
  PaymentSettingsScope,
} from "@/lib/payments-settings/contract";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Quotes and Azur completed Stripe sandbox card checkouts and refunds through
 * Payments on the current code. Wallets have not been shown to work on the
 * shared sandbox account, so they stay unconfirmed.
 */
const REGISTERED_SANDBOX_CAPABILITIES: PaymentCapabilities = {
  hostedCheckout: "enabled",
  refunds: "enabled",
  partialRefunds: "enabled",
  paymentMethods: { card: "enabled", apple_pay: "unconfirmed", google_pay: "unconfirmed" },
};

/**
 * A storefront without a Payments registration still takes the legacy QOS
 * Stripe sandbox path today. Only card is offered on that path.
 */
const UNREGISTERED_CAPABILITIES: PaymentCapabilities = {
  hostedCheckout: "unconfirmed",
  refunds: "unconfirmed",
  partialRefunds: "unconfirmed",
  paymentMethods: { card: "enabled", apple_pay: "unconfirmed", google_pay: "unconfirmed" },
};

function cloneCapabilities(capabilities: PaymentCapabilities): PaymentCapabilities {
  return { ...capabilities, paymentMethods: { ...capabilities.paymentMethods } };
}

function read(source: EnvSource, name: string) {
  return source[name]?.trim() || undefined;
}

function redirectSettings(source: EnvSource) {
  try {
    return readCheckoutPaymentConfig(source);
  } catch (error) {
    if (!(error instanceof CheckoutPaymentConfigError)) {
      throw error;
    }
    // Checkout itself refuses to start with invalid redirect settings.
    return { usesServerChosenCheckoutUrls: true, usesConfiguredReturnBaseUrl: true };
  }
}

/**
 * The operator section is read from the server-side store mapping and the API
 * container's settings, so routing to a Payments merchant can only be changed
 * by the operator. A storefront is registered only when both its tenant and
 * its storefront match the mapping; a storefront ID reused by another tenant
 * is unregistered.
 */
export function resolveOperatorPaymentBinding(
  input: { tenantPublicId: string; storefrontPublicId: string },
  source: EnvSource = process.env,
): { scope: PaymentSettingsScope; operator: OperatorPaymentSettings } {
  const mapping = findRegisteredStorefrontMapping(input);

  if (!mapping) {
    return {
      scope: {
        tenantPublicId: input.tenantPublicId,
        storefrontPublicId: input.storefrontPublicId,
        authorizedBranches: { mode: "listed", locationPublicIds: [] },
      },
      operator: {
        registration: "unregistered",
        bindingKey: null,
        environment: "sandbox",
        currency: { code: "AED", exponent: 2 },
        processingOwner: "legacy_qos",
        pilotEnabled: false,
        merchantReference: null,
        merchantId: null,
        provider: "stripe",
        providerAccountId: null,
        returnUrl: null,
        cancelUrl: null,
        redirectAllowlist: ["checkout.stripe.com"],
        capabilities: cloneCapabilities(UNREGISTERED_CAPABILITIES),
        configurationComplete: false,
        missingConfiguration: [],
        newCheckoutsBlocked: isUnregisteredStorefrontCheckoutBlocked(input, redirectSettings(source)),
        legacyCheckoutReturn: { source: "server_checkout_urls", ready: true },
      },
    };
  }

  const missing: string[] = [];
  try {
    readPaymentsServiceApiConfig(source);
  } catch (error) {
    if (!(error instanceof PaymentsServiceConfigError)) {
      throw error;
    }
    missing.push("PAYMENTS_SERVICE_*");
  }

  const merchantReference = read(source, mapping.env.merchantReference) ?? null;
  const merchantIdValue = read(source, mapping.env.eventMerchantId)?.toLowerCase();
  const merchantId = merchantIdValue && UUID_PATTERN.test(merchantIdValue) ? merchantIdValue : null;
  const returnUrl = read(source, mapping.env.returnUrl) ?? null;
  const cancelUrl = read(source, mapping.env.cancelUrl) ?? null;

  if (!merchantReference) missing.push(mapping.env.merchantReference);
  if (!merchantId) missing.push(mapping.env.eventMerchantId);
  if (!returnUrl) missing.push(mapping.env.returnUrl);
  if (!cancelUrl) missing.push(mapping.env.cancelUrl);

  try {
    readPaymentsMerchantRuntime(mapping.key, source);
  } catch (error) {
    if (!(error instanceof PaymentsServiceConfigError)) {
      throw error;
    }
    if (missing.length === 0) {
      // Present but invalid; the message names settings, never values.
      missing.push(error.message);
    }
  }

  const pilotEnabled = isPaymentsPilotEnabled(mapping.key, source);

  return {
    scope: {
      tenantPublicId: mapping.tenantPublicId,
      storefrontPublicId: mapping.storefrontPublicId,
      authorizedBranches:
        mapping.locationPublicIds === null
          ? { mode: "any_bound_branch" }
          : { mode: "listed", locationPublicIds: [...mapping.locationPublicIds] },
    },
    operator: {
      registration: "registered",
      bindingKey: mapping.key,
      environment: "sandbox",
      currency: { code: "AED", exponent: 2 },
      processingOwner: pilotEnabled ? "payments_service" : "legacy_qos",
      pilotEnabled,
      merchantReference,
      merchantId,
      provider: "stripe",
      providerAccountId: null,
      returnUrl,
      cancelUrl,
      redirectAllowlist: readAllowedRedirectHosts(source),
      capabilities: cloneCapabilities(REGISTERED_SANDBOX_CAPABILITIES),
      configurationComplete: missing.length === 0,
      missingConfiguration: missing,
      newCheckoutsBlocked: false,
      legacyCheckoutReturn: {
        source: mapping.legacyRedirect,
        ready: isLegacyCheckoutRedirectReady(input, source),
      },
    },
  };
}
