import { NextResponse } from "next/server";

import { db } from "@/db";
import {
  describeCheckoutPaymentConfig,
  readCheckoutPaymentConfig,
} from "@/lib/checkout/payment-config";
import { requireActiveStaffMembership, requireStaffIdentity } from "@/lib/staff/auth";
import { requireBranchContextMembership } from "@/lib/staff/branch-context";
import { BRANCH_SEARCH_PARAM } from "@/lib/staff/branch-selection";
import { staffErrorResponse, staffPrivateErrorResponse } from "@/lib/staff/http";
import { staffPrivateCacheControl } from "@/lib/staff/session";
import {
  getStaffAnalytics,
  getStaffSettings,
  listStaffCustomers,
  listStaffOrders,
  staffStripeIntegrationView,
} from "@/lib/staff/workspace";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string }>;
};

/* section=orders follows the staff orders route: branch-scoped membership,
   the `branch` and `limit` parameters, and private responses throughout. */
async function getOrders(request: Request, tenantId: string, params: URLSearchParams) {
  try {
    const identity = await requireStaffIdentity(request);
    const membership = await requireBranchContextMembership(db, tenantId, identity.subject);
    const orders = await listStaffOrders(db, tenantId, membership, params.get(BRANCH_SEARCH_PARAM), {
      limit: params.get("limit"),
    });
    return NextResponse.json({ orders }, { headers: staffPrivateCacheControl() });
  } catch (error) {
    return staffPrivateErrorResponse(error);
  }
}

export async function GET(request: Request, context: RouteContext) {
  const params = new URL(request.url).searchParams;
  const section = params.get("section");
  if (section === "orders") {
    return getOrders(request, (await context.params).tenantId, params);
  }

  try {
    const { tenantId } = await context.params;
    const identity = await requireStaffIdentity(request);
    await requireActiveStaffMembership(db, tenantId, identity.subject);

    if (section === "customers") {
      return NextResponse.json({
        customers: await listStaffCustomers(db, tenantId),
      });
    }

    if (section === "integrations") {
      return NextResponse.json({
        integrations: [
          staffStripeIntegrationView(
            describeCheckoutPaymentConfig(readCheckoutPaymentConfig()),
          ),
        ],
      });
    }

    if (section === "analytics") {
      return NextResponse.json({
        analytics: await getStaffAnalytics(db, tenantId),
      });
    }

    if (section === "settings") {
      const settings = await getStaffSettings(db, tenantId);
      if (!settings) {
        return NextResponse.json({ error: "Business not found." }, { status: 404 });
      }

      return NextResponse.json({ settings });
    }

    return NextResponse.json({ error: "Unknown workspace section." }, { status: 400 });
  } catch (error) {
    return staffErrorResponse(error);
  }
}
