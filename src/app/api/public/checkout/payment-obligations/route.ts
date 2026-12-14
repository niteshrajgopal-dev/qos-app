import { NextResponse } from "next/server";

import { db } from "@/db";
import { readAccountBasketContextFromRequest } from "@/lib/basket/account-context";
import { CustomerBasketError } from "@/lib/basket/customer-basket";
import { mapBasketRouteError } from "@/lib/basket/http";
import { CheckoutConflictError } from "@/lib/checkout/checkout-conflict";
import { mapCheckoutRouteError } from "@/lib/checkout/http";
import { readAuthenticatedPaymentObligation } from "@/lib/checkout/payment-obligations";
import { parseSupportedCheckoutContractVersion } from "@/lib/checkout/storefront-checkout-contract";
import { customerPrivateCacheControl } from "@/lib/customer/session";

export const dynamic = "force-dynamic";

function readLookup(params: URLSearchParams) {
  for (const field of ["storefrontPublicId", "locationPublicId", "basketPublicId", "basketVersion", "contractVersion"]) {
    if (params.getAll(field).length > 1) {
      throw new CustomerBasketError(`${field} must be supplied only once.`, 400, field);
    }
  }

  const version = params.get("contractVersion");
  if (version && !/^\d+$/.test(version)) {
    throw new CustomerBasketError("Invalid contractVersion.", 400, "contractVersion");
  }
  const contractVersion = parseSupportedCheckoutContractVersion(
    version,
    "checkout payment obligation",
    (message, status) => new CustomerBasketError(message, status, "contractVersion"),
  );
  const basketPublicId = params.get("basketPublicId")?.trim();
  if (!basketPublicId) {
    throw new CustomerBasketError("basketPublicId query parameter is required.", 400, "basketPublicId");
  }

  const raw = params.get("basketVersion") ?? "";
  const basketVersion = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(basketVersion)) {
    throw new CustomerBasketError("basketVersion must be a positive integer.", 400, "basketVersion");
  }
  return { contractVersion, basketPublicId, basketVersion };
}

export async function GET(request: Request) {
  const headers = customerPrivateCacheControl();
  try {
    const input = readLookup(new URL(request.url).searchParams);
    const context = readAccountBasketContextFromRequest(request);
    const obligation = await readAuthenticatedPaymentObligation(db, request, context, input);
    return NextResponse.json({ obligation }, { headers });
  } catch (error) {
    const mapped = error instanceof CheckoutConflictError
      ? mapCheckoutRouteError(error)
      : mapBasketRouteError(error);
    const body = mapped.statusCode >= 500
      ? { error: "Unable to check the payment status." }
      : mapped.body;
    return NextResponse.json(body, { status: mapped.statusCode, headers });
  }
}
