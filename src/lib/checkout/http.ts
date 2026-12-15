import { NextResponse } from "next/server";

import { CheckoutConflictError } from "@/lib/checkout/checkout-conflict";
import { CheckoutPaymentContractError } from "@/lib/checkout/checkout-payment-contract";
import { CheckoutPaymentError } from "@/lib/checkout/checkout-payment-attempt";
import { CheckoutPaymentOutcomeContractError } from "@/lib/checkout/checkout-payment-outcome-contract";
import {
  CheckoutPaymentOutcomeError,
  CheckoutWebhookError,
} from "@/lib/checkout/checkout-payment-outcome";
import { CheckoutQuoteContractError } from "@/lib/checkout/checkout-quote-contract";
import { CheckoutQuoteError } from "@/lib/checkout/checkout-quote";
import { CheckoutPricingError } from "@/lib/checkout/pricing-arithmetic";
import { CheckoutPaymentConfigError } from "@/lib/checkout/payment-config";
import { BasketMenuEligibilityError } from "@/lib/basket/menu-eligibility";
import { StorefrontDeploymentBindingError } from "@/lib/storefront/storefront-deployment-binding";
import { mapTenantInactiveRouteError } from "@/lib/tenant/tenant-status";

export function mapCheckoutRouteError(error: unknown) {
  const tenantInactive = mapTenantInactiveRouteError(error);
  if (tenantInactive) {
    return tenantInactive;
  }

  if (error instanceof CheckoutConflictError) {
    return {
      statusCode: error.statusCode,
      body: {
        error: error.message,
        code: error.code,
        field: error.field,
        paymentAttemptPublicId: error.paymentAttemptPublicId,
        quotePublicId: error.quotePublicId,
        ...(error.blockingBasketVersion !== undefined ? { blockingBasketVersion: error.blockingBasketVersion } : {}),
      },
    };
  }

  if (error instanceof CheckoutPaymentContractError) {
    return {
      statusCode: error.statusCode,
      body: { error: error.message, field: error.field },
    };
  }

  if (error instanceof CheckoutPaymentOutcomeContractError) {
    return {
      statusCode: error.statusCode,
      body: { error: error.message, field: error.field },
    };
  }

  if (error instanceof CheckoutPaymentOutcomeError) {
    return {
      statusCode: error.statusCode,
      body: { error: error.message, field: error.field },
    };
  }

  if (error instanceof CheckoutWebhookError) {
    return {
      statusCode: error.statusCode,
      body: { error: error.message },
    };
  }

  if (error instanceof CheckoutPaymentConfigError) {
    return {
      statusCode: 500,
      body: { error: error.message },
    };
  }

  if (error instanceof CheckoutPaymentError) {
    return {
      statusCode: error.statusCode,
      body: {
        error: error.message,
        field: error.field,
        ...(error.lineValidations && { code: "lines_ineligible" }),
        lineValidations: error.lineValidations,
      },
    };
  }

  if (error instanceof CheckoutQuoteContractError) {
    return {
      statusCode: error.statusCode,
      body: { error: error.message, field: error.field },
    };
  }

  if (error instanceof CheckoutQuoteError) {
    return {
      statusCode: error.statusCode,
      body: {
        error: error.message,
        field: error.field,
        ...(error.priceCorrections && { code: "prices_changed" }),
        priceCorrections: error.priceCorrections,
      },
    };
  }

  if (error instanceof StorefrontDeploymentBindingError) {
    return {
      statusCode: error.statusCode,
      body: { error: error.message, field: error.field },
    };
  }

  if (error instanceof BasketMenuEligibilityError) {
    return {
      statusCode: error.statusCode,
      body: { error: error.message, field: error.field },
    };
  }

  if (error instanceof CheckoutPricingError) {
    return {
      statusCode: error.statusCode,
      body: {
        error: error.message,
        field: error.field,
        reason: error.reason,
      },
    };
  }

  if (error instanceof Error) {
    return {
      statusCode: 500,
      body: { error: error.message },
    };
  }

  return {
    statusCode: 500,
    body: { error: "Unexpected error." },
  };
}

export function checkoutErrorResponse(error: unknown) {
  const mapped = mapCheckoutRouteError(error);
  return NextResponse.json(mapped.body, {
    status: mapped.statusCode,
    headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
}
