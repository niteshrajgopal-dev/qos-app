import { NextResponse } from "next/server";

import { db } from "@/db";
import { paymentSettingsErrorResponse } from "@/lib/payments-settings/http";
import { publishStorefrontPaymentSettingsAsAdministrator } from "@/lib/payments-settings/repository";
import { requireStaffIdentity } from "@/lib/staff/auth";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string; storefrontPublicId: string }>;
};

export async function POST(request: Request, context: RouteContext) {
  try {
    const { tenantId, storefrontPublicId } = await context.params;
    const identity = await requireStaffIdentity(request);
    const body = await request.json().catch(() => null);
    const paymentSettings = await publishStorefrontPaymentSettingsAsAdministrator(
      db,
      tenantId,
      identity.subject,
      storefrontPublicId,
      body,
    );

    return NextResponse.json({ paymentSettings }, { headers: staffPrivateCacheControl() });
  } catch (error) {
    return paymentSettingsErrorResponse(error);
  }
}
