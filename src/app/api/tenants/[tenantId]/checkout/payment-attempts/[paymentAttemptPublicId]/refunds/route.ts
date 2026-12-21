import { NextResponse } from "next/server";

import { db } from "@/db";
import { checkoutStaffErrorResponse } from "@/lib/checkout/staff-http";
import {
  assertStaffPaymentAttemptBranch,
  requestCheckoutPaymentRefund,
} from "@/lib/checkout/payment-refunds";
import { requireStaffIdentity, StaffAuthorizationError } from "@/lib/staff/auth";
import { requireBranchContextMembership } from "@/lib/staff/branch-context";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string; paymentAttemptPublicId: string }>;
};

export async function POST(request: Request, context: RouteContext) {
  try {
    const { tenantId, paymentAttemptPublicId } = await context.params;
    const identity = await requireStaffIdentity(request);
    const membership = await requireBranchContextMembership(db, tenantId, identity.subject);
    // Role first: a non-admin gets the same 403 for missing, other-branch and
    // own-branch attempts. The branch check stays as defense in depth.
    if (membership.role !== "administrator") {
      throw new StaffAuthorizationError("Administrator membership is required for this action.");
    }
    await assertStaffPaymentAttemptBranch(db, tenantId, paymentAttemptPublicId, membership);
    const body = (await request.json()) as Record<string, unknown>;

    const refund = await requestCheckoutPaymentRefund(db, {
      tenantId,
      actorSubject: identity.subject,
      paymentAttemptPublicId,
      body,
    });

    return NextResponse.json({ refund }, { headers: staffPrivateCacheControl() });
  } catch (error) {
    return checkoutStaffErrorResponse(error);
  }
}
