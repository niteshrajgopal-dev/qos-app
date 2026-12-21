import type { DbClient } from "@/db/client";
import type { EnvSource } from "@/lib/env";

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

export function requireExplicitAuthSecret(_env: EnvSource): string {
  throw new Error("not implemented");
}

export function readDevStaffAdminSeedInput(
  _env: EnvSource,
): DevStaffAdminSeedInput {
  throw new Error("not implemented");
}

export async function ensureDevStaffAdmin(
  _db: DbClient,
  _env: EnvSource,
): Promise<DevStaffAdminSeedResult> {
  throw new Error("not implemented");
}
