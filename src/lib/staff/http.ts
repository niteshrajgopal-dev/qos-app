import { NextResponse } from "next/server";

import {
  AccessRequestConflictError,
  AccessRequestError,
} from "@/lib/staff/access-requests";
import { StaffAuthorizationError } from "@/lib/staff/auth";
import { StaffInvitationError } from "@/lib/staff/invitations";
import { StaffMembershipError } from "@/lib/staff/memberships";
import { StaffAuthError, staffPrivateCacheControl } from "@/lib/staff/session";
import { mapTenantInactiveRouteError } from "@/lib/tenant/tenant-status";

export function staffErrorResponse(error: unknown) {
  const tenantInactive = mapTenantInactiveRouteError(error);
  if (tenantInactive) {
    return NextResponse.json(tenantInactive.body, { status: tenantInactive.statusCode });
  }

  if (error instanceof StaffAuthError) {
    return NextResponse.json(
      { error: error.message, field: error.field },
      { status: error.statusCode },
    );
  }

  if (error instanceof StaffAuthorizationError) {
    return NextResponse.json(
      { error: error.message },
      { status: error.statusCode },
    );
  }

  if (error instanceof AccessRequestConflictError) {
    return NextResponse.json(
      { error: error.message },
      { status: error.statusCode },
    );
  }

  if (error instanceof StaffInvitationError) {
    return NextResponse.json(
      { error: error.message, field: error.field },
      { status: error.statusCode },
    );
  }

  if (error instanceof StaffMembershipError) {
    return NextResponse.json(
      { error: error.message, field: error.field },
      { status: error.statusCode },
    );
  }

  if (error instanceof AccessRequestError) {
    return NextResponse.json(
      { error: error.message },
      { status: error.statusCode },
    );
  }

  if (error instanceof Error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  return NextResponse.json({ error: "Unexpected error." }, { status: 500 });
}

/** Error response for routes whose success body is private staff data. */
export function staffPrivateErrorResponse(error: unknown) {
  const response = staffErrorResponse(error);
  for (const [name, value] of Object.entries(staffPrivateCacheControl())) {
    response.headers.set(name, value);
  }
  return response;
}
