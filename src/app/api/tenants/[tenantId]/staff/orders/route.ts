import { NextResponse } from "next/server";

import { db } from "@/db";
import { requireStaffIdentity } from "@/lib/staff/auth";
import { requireBranchContextMembership } from "@/lib/staff/branch-context";
import { BRANCH_SEARCH_PARAM } from "@/lib/staff/branch-selection";
import { staffErrorResponse } from "@/lib/staff/http";
import { listAuthoritativeOrders } from "@/lib/staff/orders";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string }>;
};

/* QOS-256: paid checkout obligations for the authorised tenant and selected
   branch. A missing or foreign tenant is 404; a branch outside the membership
   is 403. Neither response includes order rows. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const { tenantId } = await context.params;
    const identity = await requireStaffIdentity(request);
    const membership = await requireBranchContextMembership(db, tenantId, identity.subject);
    const requested = new URL(request.url).searchParams.get(BRANCH_SEARCH_PARAM);
    const { orders, branch } = await listAuthoritativeOrders(db, tenantId, membership, requested);

    return NextResponse.json({ orders, branch }, { headers: staffPrivateCacheControl() });
  } catch (error) {
    return staffErrorResponse(error);
  }
}
