import { NextResponse } from "next/server";

import { db } from "@/db";
import { requireStaffIdentity } from "@/lib/staff/auth";
import { requireBranchContextMembership } from "@/lib/staff/branch-context";
import { BRANCH_SEARCH_PARAM } from "@/lib/staff/branch-selection";
import { staffPrivateErrorResponse } from "@/lib/staff/http";
import { listAuthoritativeOrders } from "@/lib/staff/orders";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string }>;
};

/* QOS-256: checkout payment attempts for the authorised tenant and selected
   branch, newest first, `limit` rows (default 50, max 200) after `cursor`.
   A missing or foreign tenant is 404; a branch outside the membership is 403.
   No error response includes order rows, and every response is private. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const { tenantId } = await context.params;
    const identity = await requireStaffIdentity(request);
    const membership = await requireBranchContextMembership(db, tenantId, identity.subject);
    const params = new URL(request.url).searchParams;
    const page = await listAuthoritativeOrders(db, tenantId, membership, params.get(BRANCH_SEARCH_PARAM), {
      limit: params.get("limit"),
      cursor: params.get("cursor"),
    });

    return NextResponse.json(page, { headers: staffPrivateCacheControl() });
  } catch (error) {
    return staffPrivateErrorResponse(error);
  }
}
