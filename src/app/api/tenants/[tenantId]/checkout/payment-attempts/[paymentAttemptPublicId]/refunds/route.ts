import { NextResponse } from "next/server";

import { db } from "@/db";
import { checkoutStaffErrorResponse } from "@/lib/checkout/staff-http";
import {
  assertStaffPaymentAttemptBranch,
  requestCheckoutPaymentRefund,
} from "@/lib/checkout/payment-refunds";
import { requireStaffIdentity, StaffAuthorizationError } from "@/lib/staff/auth";
import { requireBranchContextMembership } from "@/lib/staff/branch-context";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string; paymentAttemptPublicId: string }>;
};

export async function POST(request: Request, context: RouteContext) {
  try {
    const { tenantId, paymentAttemptPublicId } = await context.params;
    const identity = await requireStaffIdentity(request);
    const membership = await requireBranchContextMembership(db, tenantId, identity.subject);
    await assertStaffPaymentAttemptBranch(db, tenantId, paymentAttemptPublicId, membership);
    if (membership.role !== "administrator") {
      throw new StaffAuthorizationError("Administrator membership is required for this action.");
    }
    const body = (await request.json()) as Record<string, unknown>;

    const refund = await requestCheckoutPaymentRefund(db, {
      tenantId,
      actorSubject: identity.subject,
      paymentAttemptPublicId,
      body,
    });

    return NextResponse.json(
      { refund },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return checkoutStaffErrorResponse(error);
  }
}
