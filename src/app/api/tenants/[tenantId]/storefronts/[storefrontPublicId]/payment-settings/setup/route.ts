import { NextResponse } from "next/server";

import { db } from "@/db";
import { paymentSettingsErrorResponse } from "@/lib/payments-settings/http";
import { getPaymentSetup, previewPaymentSetup } from "@/lib/payments-settings/setup";
import { requireStaffIdentity } from "@/lib/staff/auth";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ tenantId: string; storefrontPublicId: string }> };

async function respond(request: Request, context: Context, preview: boolean) {
  try {
    const { subject } = await requireStaffIdentity(request);
    const target = { ...await context.params, subject };
    const result = preview
      ? await previewPaymentSetup(db, target, await request.json().catch(() => null))
      : await getPaymentSetup(db, target);
    return NextResponse.json(result, { headers: staffPrivateCacheControl() });
  } catch (error) {
    const response = paymentSettingsErrorResponse(error);
    for (const [key, value] of Object.entries(staffPrivateCacheControl())) response.headers.set(key, value);
    return response;
  }
}

export function GET(request: Request, context: Context) {
  return respond(request, context, false);
}

/** Read-only, including activation and rollback proposals. No provider calls. */
export function POST(request: Request, context: Context) {
  return respond(request, context, true);
}
