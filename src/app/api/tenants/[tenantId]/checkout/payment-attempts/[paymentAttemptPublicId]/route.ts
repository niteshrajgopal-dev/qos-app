import { NextResponse } from "next/server";

import { db } from "@/db";
import { checkoutStaffErrorResponse } from "@/lib/checkout/staff-http";
import { getStaffPaymentAttemptSummary } from "@/lib/checkout/payment-refunds";
import { requireActiveStaffMembership, requireStaffIdentity } from "@/lib/staff/auth";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string; paymentAttemptPublicId: string }>;
};

export async function GET(request: Request, context: RouteContext) {
  try {
    const { tenantId, paymentAttemptPublicId } = await context.params;
    const identity = await requireStaffIdentity(request);
    await requireActiveStaffMembership(db, tenantId, identity.subject);

    const paymentAttempt = await getStaffPaymentAttemptSummary(
      db,
      tenantId,
      paymentAttemptPublicId,
    );

    return NextResponse.json(
      { paymentAttempt },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return checkoutStaffErrorResponse(error);
  }
}
