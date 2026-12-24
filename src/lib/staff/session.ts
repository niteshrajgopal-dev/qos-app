import { eq, isNull } from "drizzle-orm";

import { db } from "@/db";
import { staffAuthAccounts } from "@/db/schema";
import { isStaffCredentialDisabled } from "@/lib/staff/credential-guard";
import { readStaffEntra } from "@/lib/staff/entra";
import { getStaffAuth } from "@/lib/staff/auth-server";

export class StaffAuthError extends Error {
  readonly statusCode: number;
  readonly field?: string;

  constructor(message: string, statusCode = 401, field?: string) {
    super(message);
    this.name = "StaffAuthError";
    this.statusCode = statusCode;
    this.field = field;
  }
}

export async function getStaffSessionFromRequest(request: Request) {
  const auth = getStaffAuth();
  return auth.api.getSession({ headers: request.headers });
}

export async function requireVerifiedStaffSession(request: Request) {
  const session = await getStaffSessionFromRequest(request);

  if (!session?.user) {
    throw new StaffAuthError("Staff sign-in is required.", 401, "session");
  }

  // A disabled password account stays disabled even if a linked social
  // provider re-verifies its email or a session slipped in before the sweep.
  if (await isStaffCredentialDisabled(session.user.id)) {
    throw new StaffAuthError("Staff sign-in is required.", 401, "session");
  }

  const entra = readStaffEntra();
  if (entra && session.user.email.toLowerCase() === entra.email) {
    const accounts = await db
      .select({
        provider: staffAuthAccounts.providerId,
        accountId: staffAuthAccounts.accountId,
        passwordless: isNull(staffAuthAccounts.password),
      })
      .from(staffAuthAccounts)
      .where(eq(staffAuthAccounts.userId, session.user.id))
      .limit(2);
    if (
      accounts.length !== 1 ||
      !accounts[0].passwordless ||
      accounts[0].provider !== "microsoft" ||
      accounts[0].accountId !== entra.accountId
    ) {
      throw new StaffAuthError(
        "The approved Microsoft sign-in is required.",
        401,
      );
    }
    return session;
  }

  if (!session.user.emailVerified) {
    throw new StaffAuthError(
      "Verified staff email is required.",
      401,
      "emailVerified",
    );
  }

  return session;
}

export function staffPrivateCacheControl() {
  return {
    "Cache-Control": "private, no-store",
    Vary: "Cookie",
  };
}

export function withStaffPrivateCache(response: Response) {
  const headers = new Headers(response.headers);
  const { "Cache-Control": cacheControl, Vary: varyOn } =
    staffPrivateCacheControl();
  headers.set("Cache-Control", cacheControl);
  // Keep any Vary values the auth handler set and add Cookie once.
  const vary = (headers.get("Vary") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!vary.some((value) => value === "*" || value.toLowerCase() === "cookie")) {
    vary.push(varyOn);
  }
  headers.set("Vary", vary.join(", "));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
