import { toNextJsHandler } from "better-auth/next-js";

import { getStaffAuth } from "@/lib/staff/auth-server";
import { staffPrivateCacheControl } from "@/lib/staff/session";

export const dynamic = "force-dynamic";

function getHandler() {
  return toNextJsHandler(getStaffAuth());
}

function withPrivateCache(response: Response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(staffPrivateCacheControl())) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function GET(request: Request) {
  return withPrivateCache(await getHandler().GET(request));
}

export async function POST(request: Request) {
  return withPrivateCache(await getHandler().POST(request));
}

export async function PATCH(request: Request) {
  return withPrivateCache(await getHandler().PATCH(request));
}

export async function PUT(request: Request) {
  return withPrivateCache(await getHandler().PUT(request));
}

export async function DELETE(request: Request) {
  return withPrivateCache(await getHandler().DELETE(request));
}
