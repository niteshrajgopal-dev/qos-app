import { NextResponse } from "next/server";

import { db } from "@/db";
import { readAccountBasketContextFromRequest } from "@/lib/basket/account-context";
import { basketErrorResponse } from "@/lib/basket/http";
import { CustomerBasketError } from "@/lib/basket/customer-basket";
import { CustomerAuthError } from "@/lib/customer/session";
import { CheckoutPaymentContractError } from "@/lib/checkout/checkout-payment-contract";
import {
  checkoutPaymentPrivateCacheControl,
  createAuthenticatedPaymentAttempt,
} from "@/lib/checkout/checkout-payment-attempt";
import { checkoutErrorResponse } from "@/lib/checkout/http";
import {
  assertNoServerOwnedCheckoutFields,
  parseSupportedCheckoutContractVersion,
  toStorefrontCheckoutAttemptFromCreate,
} from "@/lib/checkout/storefront-checkout-contract";
import { BasketMenuEligibilityError } from "@/lib/basket/menu-eligibility";

export const dynamic = "force-dynamic";

function mapRouteError(error: unknown) {
  if (
    error instanceof CustomerBasketError ||
    error instanceof CustomerAuthError ||
    error instanceof BasketMenuEligibilityError
  ) {
    return basketErrorResponse(error);
  }

  return checkoutErrorResponse(error);
}

export async function POST(request: Request) {
  try {
    const url = new URL(request.url);
    const contractVersion = parseSupportedCheckoutContractVersion(
      url.searchParams.get("contractVersion"),
      "checkout payment",
      (message, status) => new CheckoutPaymentContractError(message, status, "contractVersion"),
    );

    const context = readAccountBasketContextFromRequest(request);
    const body = (await request.json()) as Record<string, unknown>;
    if (contractVersion === 2) {
      assertNoServerOwnedCheckoutFields(body);
    }

    const paymentAttempt = await createAuthenticatedPaymentAttempt(
      db,
      request,
      context,
      body,
    );

    if (contractVersion === 2) {
      return NextResponse.json(
        { checkout: toStorefrontCheckoutAttemptFromCreate(paymentAttempt, context) },
        { headers: checkoutPaymentPrivateCacheControl() },
      );
    }

    return NextResponse.json(
      { paymentAttempt },
      { headers: checkoutPaymentPrivateCacheControl() },
    );
  } catch (error) {
    return mapRouteError(error);
  }
}
