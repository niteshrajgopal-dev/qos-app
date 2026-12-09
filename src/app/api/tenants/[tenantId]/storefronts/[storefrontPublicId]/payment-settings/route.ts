import { NextResponse } from "next/server";

import { db } from "@/db";
import { paymentSettingsErrorResponse } from "@/lib/payments-settings/http";
import { getStorefrontPaymentSettingsForStaff } from "@/lib/payments-settings/repository";
import { requireStaffIdentity } from "@/lib/staff/auth";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string; storefrontPublicId: string }>;
};

/** Any active staff member of the tenant can read; only the tenant section is editable. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const { tenantId, storefrontPublicId } = await context.params;
    const identity = await requireStaffIdentity(request);
    const paymentSettings = await getStorefrontPaymentSettingsForStaff(
      db,
      tenantId,
      identity.subject,
      storefrontPublicId,
    );

    return NextResponse.json({ paymentSettings }, { headers: staffPrivateCacheControl() });
  } catch (error) {
    return paymentSettingsErrorResponse(error);
  }
}
