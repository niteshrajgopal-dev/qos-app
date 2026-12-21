import { NextResponse } from "next/server";

import { db } from "@/db";
import { paymentSettingsErrorResponse } from "@/lib/payments-settings/http";
import { switchPaymentRoute } from "@/lib/payments-settings/setup";
import { requireStaffIdentity } from "@/lib/staff/auth";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ tenantId: string; storefrontPublicId: string }> };

export async function POST(request: Request, context: Context) {
  const headers = staffPrivateCacheControl();
  try {
    const { subject } = await requireStaffIdentity(request);
    if (request.headers.get("X-QOS-Route-Confirmation") !== "new-orders" ||
        request.headers.get("content-type")?.split(";")[0].trim() !== "application/json" ||
        request.headers.get("sec-fetch-site") === "cross-site") {
      return NextResponse.json({ error: "Review this route in Payment setup." }, { status: 403, headers });
    }
    const result = await switchPaymentRoute(db, { ...await context.params, subject }, await request.json().catch(() => null));
    return NextResponse.json(result, { headers });
  } catch (error) {
    const response = paymentSettingsErrorResponse(error);
    for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
    return response;
  }
}
