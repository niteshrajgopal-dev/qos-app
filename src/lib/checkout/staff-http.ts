import { NextResponse } from "next/server";

import { CheckoutRefundError } from "@/lib/checkout/payment-refunds";
import { StaffAuthorizationError } from "@/lib/staff/auth";
import { StaffAuthError, staffPrivateCacheControl } from "@/lib/staff/session";
import { mapTenantInactiveRouteError } from "@/lib/tenant/tenant-status";

function checkoutStaffErrorBody(error: unknown) {
  const tenantInactive = mapTenantInactiveRouteError(error);
  if (tenantInactive) {
    return NextResponse.json(tenantInactive.body, { status: tenantInactive.statusCode });
  }

  if (error instanceof CheckoutRefundError) {
    return NextResponse.json(
      { error: error.message, field: error.field },
      { status: error.statusCode },
    );
  }

  if (error instanceof StaffAuthError) {
    return NextResponse.json({ error: error.message, field: error.field }, { status: error.statusCode });
  }

  if (error instanceof StaffAuthorizationError) {
    return NextResponse.json({ error: error.message }, { status: error.statusCode });
  }

  if (error instanceof SyntaxError) {
    return NextResponse.json({ error: "Request body must be JSON." }, { status: 400 });
  }

  return NextResponse.json({ error: "Unexpected error." }, { status: 500 });
}

export function checkoutStaffErrorResponse(error: unknown) {
  const response = checkoutStaffErrorBody(error);
  for (const [name, value] of Object.entries(staffPrivateCacheControl())) {
    response.headers.set(name, value);
  }
  return response;
}
