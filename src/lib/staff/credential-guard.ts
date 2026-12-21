import { verifyPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";

import { db } from "@/db";
import { staffAuthAccounts } from "@/db/schema";

const CREDENTIAL_PROVIDER = "credential";

async function loadCredential(userId: string) {
  const [credential] = await db
    .select({ password: staffAuthAccounts.password })
    .from(staffAuthAccounts)
    .where(
      and(
        eq(staffAuthAccounts.userId, userId),
        eq(staffAuthAccounts.providerId, CREDENTIAL_PROVIDER),
      ),
    )
    .limit(1);
  return credential ?? null;
}

/**
 * A disabled staff password account keeps its `credential` row with a null
 * password. Better Auth only creates credential rows with a hash, so this
 * marker needs no schema change and also covers linked social logins.
 */
export async function isStaffCredentialDisabled(userId: string) {
  const credential = await loadCredential(userId);
  return credential !== null && credential.password === null;
}

type SessionCreateContext = {
  path?: string;
  body?: unknown;
} | null;

/**
 * `databaseHooks.session.create.before` guard. Refuses a session for a
 * disabled account from any sign-in method. For email sign-in, re-checks the
 * submitted password against the credential committed now, so a sign-in that
 * verified a hash before a concurrent rotation or disable cannot create a
 * session afterwards.
 */
export async function allowStaffSessionCreate(
  userId: string,
  context: SessionCreateContext | undefined,
) {
  const credential = await loadCredential(userId);
  if (credential && credential.password === null) {
    return false;
  }
  if (context?.path !== "/sign-in/email") {
    return true;
  }
  const password = (context.body as { password?: unknown } | undefined)
    ?.password;
  if (!credential?.password || typeof password !== "string") {
    return false;
  }
  return verifyPassword({ hash: credential.password, password });
}
