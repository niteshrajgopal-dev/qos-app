import { NextResponse } from "next/server";

import { db } from "@/db";
import { checkoutStaffErrorResponse } from "@/lib/checkout/staff-http";
import { requestCheckoutPaymentRefund } from "@/lib/checkout/payment-refunds";
import { requireAdministratorMembership, requireStaffIdentity } from "@/lib/staff/auth";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string; paymentAttemptPublicId: string }>;
};

export async function POST(request: Request, context: RouteContext) {
  try {
    const { tenantId, paymentAttemptPublicId } = await context.params;
    const identity = await requireStaffIdentity(request);
    await requireAdministratorMembership(db, tenantId, identity.subject);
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
