import { NextResponse } from "next/server";

import { BasketContractError } from "@/lib/basket/basket-contract";
import {
  AnonymousBasketError,
} from "@/lib/basket/anonymous-basket";
import { AnonymousBasketAuthError } from "@/lib/basket/session-cookies";
import { BasketMenuEligibilityError } from "@/lib/basket/menu-eligibility";
import { CustomerBasketError } from "@/lib/basket/customer-basket";
import { BasketMergeError } from "@/lib/basket/basket-merge";
import { CustomerAuthError, customerPrivateCacheControl } from "@/lib/customer/session";
import { StorefrontDeploymentBindingError } from "@/lib/storefront/storefront-deployment-binding";
import { mapTenantInactiveRouteError } from "@/lib/tenant/tenant-status";

export function mapBasketRouteError(error: unknown) {
  const tenantInactive = mapTenantInactiveRouteError(error);
  if (tenantInactive) {
    return tenantInactive;
  }

  if (error instanceof BasketContractError) {
    return {
      statusCode: error.statusCode,
      body: {
        error: error.message,
        field: error.field,
        supportedContractVersions: error.supportedContractVersions,
      },
    };
  }

  if (error instanceof AnonymousBasketAuthError) {
    return {
      statusCode: error.statusCode,
      body: { error: error.message, field: error.field },
    };
  }

  if (error instanceof AnonymousBasketError) {
    return {
      statusCode: error.statusCode,
      body: { error: error.message, field: error.field },
    };
  }

  if (error instanceof CustomerBasketError) {
    return {
      statusCode: error.statusCode,
      body: { error: error.message, field: error.field },
    };
  }

  if (error instanceof BasketMergeError) {
    return {
      statusCode: error.statusCode,
      body: {
        error: error.message,
        field: error.field,
        lineValidations: error.lineValidations,
      },
    };
  }

  if (error instanceof CustomerAuthError) {
    return {
      statusCode: error.statusCode,
      body: { error: error.message, field: error.field },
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

export function basketErrorResponse(error: unknown) {
  const mapped = mapBasketRouteError(error);
  return NextResponse.json(mapped.body, {
    status: mapped.statusCode,
    headers: customerPrivateCacheControl(),
  });
}
