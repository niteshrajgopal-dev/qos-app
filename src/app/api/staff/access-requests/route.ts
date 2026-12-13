import { NextResponse } from "next/server";

import { db } from "@/db";
import { submitAccessRequest } from "@/lib/staff/access-requests";
import { QUOTES_TENANT_PUBLIC_ID } from "@/lib/seed/constants";
import { readStaffEntra } from "@/lib/staff/entra";
import {
  StaffAuthorizationError,
  requireStaffIdentity,
} from "@/lib/staff/auth";
import { staffErrorResponse } from "@/lib/staff/http";

export const dynamic = "force-dynamic";

type SubmitAccessRequestBody = {
  tenantPublicId?: string;
};

export async function POST(request: Request) {
  try {
    const identity = await requireStaffIdentity(request);
    const body = (await request.json()) as SubmitAccessRequestBody;
    if (
      identity.email.toLowerCase() === readStaffEntra()?.email &&
      body.tenantPublicId !== QUOTES_TENANT_PUBLIC_ID
    ) {
      throw new StaffAuthorizationError(
        "This Microsoft sign-in is restricted to Quotes Development.",
      );
    }
    const result = await submitAccessRequest(db, {
      tenantPublicId: body.tenantPublicId ?? "",
      identity,
    });

    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return staffErrorResponse(error);
  }
}
