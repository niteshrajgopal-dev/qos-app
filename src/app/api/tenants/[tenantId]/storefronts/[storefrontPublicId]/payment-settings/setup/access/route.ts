import { NextResponse } from "next/server";

import { db } from "@/db";
import { paymentSettingsErrorResponse } from "@/lib/payments-settings/http";
import { checkMerchantCard, checkSandboxManifest, checkStripeSandboxRead } from "@/lib/payments-service/client";
import { readPaymentsServiceApiConfig } from "@/lib/payments-service/config";
import { getPaymentSetup } from "@/lib/payments-settings/setup";
import { requireStaffIdentity } from "@/lib/staff/auth";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ tenantId: string; storefrontPublicId: string }> };

/** Explicit diagnostic. Complete authorization and release database locks before external I/O. */
export async function POST(request: Request, context: Context) {
  try {
    const { subject } = await requireStaffIdentity(request);
    const target = { ...await context.params, subject };
    const data = await getPaymentSetup(db, target);
    if (data.kind !== "setup") throw new Error("Expected payment setup");
    const { operator, scope } = data.current;
    const config = data.connection.applicationMatches && operator.registration === "registered" &&
      operator.environment === "sandbox" && operator.provider === "stripe" && operator.providerAccountId
      ? readPaymentsServiceApiConfig() : null;
    const access = config ? await checkSandboxManifest(config) : "unavailable";
    // Only the authorized server-side binding supplies the reference.
    const merchantCard = config && access === "supported"
      ? await checkMerchantCard(config, operator.merchantReference) : "unavailable";
    const probe = request.headers.get("X-QOS-Stripe-Read");
    const stripeRead = probe === null ? undefined :
      config && merchantCard === "enabled" && operator.routeVersion != null && probe === String(operator.routeVersion)
        ? await checkStripeSandboxRead(config, operator) : "unavailable";
    return NextResponse.json({
      tenantPublicId: scope.tenantPublicId, storefrontPublicId: scope.storefrontPublicId,
      routeVersion: operator.routeVersion ?? null, access, merchantCard, stripeRead,
    }, { headers: staffPrivateCacheControl() });
  } catch (error) {
    const response = paymentSettingsErrorResponse(error);
    for (const [key, value] of Object.entries(staffPrivateCacheControl())) response.headers.set(key, value);
    return response;
  }
}
