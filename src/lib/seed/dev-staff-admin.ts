import { randomUUID } from "node:crypto";

import { hashPassword, verifyPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";

import type { DbClient } from "@/db/client";
import { staffAuthAccounts, staffAuthUsers } from "@/db/schema";
import type { EnvSource } from "@/lib/env";
import { assertDevOnlySeedTarget } from "@/lib/seed/dev-only-environment";
import { staffPasswordPolicyError } from "@/lib/staff/password-policy";

export class DevStaffAdminSeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DevStaffAdminSeedError";
  }
}

export type DevStaffAdminSeedInput = {
  email: string;
  password: string;
  name: string;
};

export type DevStaffAdminSeedResult = {
  userId: string;
  email: string;
  created: boolean;
  credentialStatus: "created" | "unchanged" | "disabled";
};

const CREDENTIAL_PROVIDER = "credential";

export function requireExplicitAuthSecret(env: EnvSource): string {
  const secret =
    env.STAFF_BETTER_AUTH_SECRET?.trim() || env.BETTER_AUTH_SECRET?.trim();
  if (!secret) {
    throw new DevStaffAdminSeedError(
      "STAFF_BETTER_AUTH_SECRET or BETTER_AUTH_SECRET is required. Refusing to use a predictable fallback.",
    );
  }
  return secret;
}

export function readDevStaffAdminSeedInput(
  env: EnvSource,
): DevStaffAdminSeedInput {
  const email = env.QOS_DEV_STAFF_ADMIN_EMAIL?.trim().toLowerCase() ?? "";
  // Used exactly as provided: surrounding whitespace is part of the password.
  const password = env.QOS_DEV_STAFF_ADMIN_PASSWORD ?? "";
  const name = env.QOS_DEV_STAFF_ADMIN_NAME?.trim() || "Staff administrator";

  if (!email) {
    throw new DevStaffAdminSeedError(
      "QOS_DEV_STAFF_ADMIN_EMAIL is required. Refusing to use an embedded shared-admin address.",
    );
  }
  if (!password.trim()) {
    throw new DevStaffAdminSeedError(
      "QOS_DEV_STAFF_ADMIN_PASSWORD is required. Refusing to use an embedded or fallback staff password.",
    );
  }
  const policyError = staffPasswordPolicyError(
    password,
    "QOS_DEV_STAFF_ADMIN_PASSWORD",
  );
  if (policyError) {
    throw new DevStaffAdminSeedError(policyError);
  }

  return { email, password, name };
}

async function hashStaffPassword(password: string) {
  const passwordHash = await hashPassword(password);
  if (
    passwordHash === password ||
    passwordHash.includes(password) ||
    !(await verifyPassword({ hash: passwordHash, password }))
  ) {
    throw new DevStaffAdminSeedError(
      "Staff password hashing did not produce a verifiable hash.",
    );
  }
  return passwordHash;
}

export async function ensureDevStaffAdmin(
  db: DbClient,
  env: EnvSource,
): Promise<DevStaffAdminSeedResult> {
  const input = readDevStaffAdminSeedInput(env);
  assertDevOnlySeedTarget(env);

  const [existing] = await db
    .select({ id: staffAuthUsers.id, email: staffAuthUsers.email })
    .from(staffAuthUsers)
    .where(eq(staffAuthUsers.email, input.email))
    .limit(1);

  if (existing) {
    const accounts = await db
      .select({
        providerId: staffAuthAccounts.providerId,
        password: staffAuthAccounts.password,
      })
      .from(staffAuthAccounts)
      .where(eq(staffAuthAccounts.userId, existing.id));

    if (accounts.some((account) => account.providerId === "microsoft")) {
      throw new DevStaffAdminSeedError(
        "Refusing to restore a password on a Microsoft Entra / SSO staff account.",
      );
    }

    const credential = accounts.find(
      (account) => account.providerId === CREDENTIAL_PROVIDER,
    );
    if (!credential) {
      throw new DevStaffAdminSeedError(
        "Refusing to seed: the staff user exists but has no staff password credential. Repair or remove the partial account first.",
      );
    }
    if (!credential.password) {
      throw new DevStaffAdminSeedError(
        "Refusing to restore a disabled staff password credential.",
      );
    }

    return {
      userId: existing.id,
      email: existing.email,
      created: false,
      credentialStatus: "unchanged",
    };
  }

  const passwordHash = await hashStaffPassword(input.password);
  const userId = randomUUID();

  // One transaction: a failed credential insert must not leave a user row
  // that a rerun would mistake for a disabled account.
  await db.transaction(async (tx) => {
    await tx.insert(staffAuthUsers).values({
      id: userId,
      name: input.name,
      email: input.email,
      emailVerified: true,
    });
    await tx.insert(staffAuthAccounts).values({
      id: randomUUID(),
      userId,
      accountId: userId,
      providerId: CREDENTIAL_PROVIDER,
      password: passwordHash,
    });
  });

  return {
    userId,
    email: input.email,
    created: true,
    credentialStatus: "created",
  };
}
