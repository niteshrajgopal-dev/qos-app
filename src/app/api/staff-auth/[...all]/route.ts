import { toNextJsHandler } from "better-auth/next-js";

import { getStaffAuth } from "@/lib/staff/auth-server";
import { withStaffPrivateCache } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

function getHandler() {
  return toNextJsHandler(getStaffAuth());
}

export async function GET(request: Request) {
  return withStaffPrivateCache(await getHandler().GET(request));
}

export async function POST(request: Request) {
  return withStaffPrivateCache(await getHandler().POST(request));
}

export async function PATCH(request: Request) {
  return withStaffPrivateCache(await getHandler().PATCH(request));
}

export async function PUT(request: Request) {
  return withStaffPrivateCache(await getHandler().PUT(request));
}

export async function DELETE(request: Request) {
  return withStaffPrivateCache(await getHandler().DELETE(request));
}
