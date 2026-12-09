import { NextResponse } from "next/server";

import { db } from "@/db";
import { paymentSettingsErrorResponse } from "@/lib/payments-settings/http";
import {
  publicPaymentSettingsCacheControl,
  resolvePublicStorefrontPaymentSettings,
} from "@/lib/payments-settings/repository";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ storefrontPublicId: string }>;
};

/** Public subset of the storefront's payment settings. No session is needed or read. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const { storefrontPublicId } = await context.params;
    const url = new URL(request.url);
    const paymentSettings = await resolvePublicStorefrontPaymentSettings(
      db,
      storefrontPublicId,
      url.searchParams.get("contractVersion"),
    );

    return NextResponse.json({ paymentSettings }, { headers: publicPaymentSettingsCacheControl() });
  } catch (error) {
    return paymentSettingsErrorResponse(error);
  }
}
