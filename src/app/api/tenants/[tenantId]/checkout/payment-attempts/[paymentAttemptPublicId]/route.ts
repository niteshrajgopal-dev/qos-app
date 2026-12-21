import { NextResponse } from "next/server";

import { db } from "@/db";
import { checkoutStaffErrorResponse } from "@/lib/checkout/staff-http";
import { getStaffPaymentAttemptSummary } from "@/lib/checkout/payment-refunds";
import { requireStaffIdentity } from "@/lib/staff/auth";
import { requireBranchContextMembership } from "@/lib/staff/branch-context";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string; paymentAttemptPublicId: string }>;
};

export async function GET(request: Request, context: RouteContext) {
  try {
    const { tenantId, paymentAttemptPublicId } = await context.params;
    const identity = await requireStaffIdentity(request);
    const membership = await requireBranchContextMembership(db, tenantId, identity.subject);

    const paymentAttempt = await getStaffPaymentAttemptSummary(
      db,
      tenantId,
      paymentAttemptPublicId,
      membership,
    );

    return NextResponse.json({ paymentAttempt }, { headers: staffPrivateCacheControl() });
  } catch (error) {
    return checkoutStaffErrorResponse(error);
  }
}
