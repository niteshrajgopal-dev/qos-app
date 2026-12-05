import { NextResponse } from "next/server";

import { db } from "@/db";
import { inventoryErrorResponse } from "@/lib/inventory/http";
import { listStockMovements } from "@/lib/inventory/stock-ledger";
import { requireActiveStaffMembership, requireStaffIdentity } from "@/lib/staff/auth";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ tenantId: string }>;
};

/* QOS-201: read only. Stock changes only through the posting service. */
export async function GET(request: Request, context: RouteContext) {
  try {
    const { tenantId } = await context.params;
    const identity = await requireStaffIdentity(request);
    const membership = await requireActiveStaffMembership(db, tenantId, identity.subject);
    const params = new URL(request.url).searchParams;
    return NextResponse.json(
      await listStockMovements(db, tenantId, membership, {
        branch: params.get("branch") ?? undefined,
        warehouse: params.get("warehouse") ?? undefined,
        item: params.get("item") ?? undefined,
        kind: params.get("kind") ?? undefined,
        q: params.get("q") ?? undefined,
        asOf: params.get("asOf") ?? undefined,
        cursor: params.get("cursor") ?? undefined,
        limit: params.get("limit") ?? undefined,
      }),
    );
  } catch (error) {
    return inventoryErrorResponse(error);
  }
}
