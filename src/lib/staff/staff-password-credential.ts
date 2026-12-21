import type { DbClient } from "@/db/client";
import type { EnvSource } from "@/lib/env";

export class StaffPasswordCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaffPasswordCredentialError";
  }
}

export type StaffPasswordCredentialAction = "rotate" | "disable";

export type StaffPasswordCredentialArgs = {
  databaseHost: string;
  email: string;
  action: StaffPasswordCredentialAction;
  audit: boolean;
};

export type RedactedStaffGrant = {
  tenantPublicId: string;
  role: "administrator" | "user";
  status: "active" | "revoked";
  branches: { publicId: string }[];
};

export type RedactedStaffActivity = {
  action: string;
  entityType: string;
  entityPublicId: string;
  occurredAt: string;
  changeSummary: Record<string, unknown>;
};

export type RedactedStaffRefund = {
  publicId: string;
  status: string;
  amountMinor: number;
  currency: string;
  createdAt: string;
  tenantPublicId: string;
};

export type StaffPasswordCredentialResult = {
  action: StaffPasswordCredentialAction;
  credentialStatus: "rotated" | "disabled";
  sessionsInvalidated: number;
  email: string;
  ssoAccountsUntouched: true;
  grants?: RedactedStaffGrant[];
  adminActivity?: RedactedStaffActivity[];
  refunds?: RedactedStaffRefund[];
};

export function parseStaffPasswordCredentialArgs(
  _argv: string[],
): StaffPasswordCredentialArgs {
  throw new Error("not implemented");
}

export function readRotationPassword(_env: EnvSource): string {
  throw new Error("not implemented");
}

export async function applyStaffPasswordCredential(
  _db: DbClient,
  _input: {
    email: string;
    action: StaffPasswordCredentialAction;
    newPassword?: string;
    audit?: boolean;
    operatorSubject?: string;
  },
): Promise<StaffPasswordCredentialResult> {
  throw new Error("not implemented");
}
