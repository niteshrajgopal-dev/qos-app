import { NextResponse } from "next/server";

import { db } from "@/db";
import { paymentSettingsErrorResponse } from "@/lib/payments-settings/http";
import { saveStorefrontPaymentSettingsDraftAsAdministrator } from "@/lib/payments-settings/repository";
import { requireStaffIdentity } from "@/lib/staff/auth";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string; storefrontPublicId: string }>;
};

export async function PUT(request: Request, context: RouteContext) {
  try {
    const { tenantId, storefrontPublicId } = await context.params;
    const identity = await requireStaffIdentity(request);
    const body = await request.json().catch(() => null);
    const paymentSettings = await saveStorefrontPaymentSettingsDraftAsAdministrator(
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
