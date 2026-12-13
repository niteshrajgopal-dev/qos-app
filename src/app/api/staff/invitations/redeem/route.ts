import { NextResponse } from "next/server";

import { db } from "@/db";
import { readStaffEntra } from "@/lib/staff/entra";
import {
  StaffAuthorizationError,
  requireStaffIdentity,
} from "@/lib/staff/auth";
import { redeemStaffInvitation } from "@/lib/staff/invitations";
import { staffErrorResponse } from "@/lib/staff/http";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const identity = await requireStaffIdentity(request);
    if (identity.email.toLowerCase() === readStaffEntra()?.email) {
      throw new StaffAuthorizationError(
        "Use the Quotes Development access request for this Microsoft sign-in.",
      );
    }
    const body = (await request.json()) as { token?: string };

    const result = await redeemStaffInvitation(db, {
      token: body.token ?? "",
      identity,
    });

    return NextResponse.json(
      { redemption: result },
      { headers: staffPrivateCacheControl() },
    );
  } catch (error) {
    return staffErrorResponse(error);
  }
}
