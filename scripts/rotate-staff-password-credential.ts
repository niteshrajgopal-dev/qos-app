/**
 * Operator-run staff password credential rotation and disable.
 * Uses DATABASE_URL + --database-host only; never loads a local env file.
 * The helper runs `set local role qos_app` on the restricted operator path.
 * Never pass or print a password, hash, or session token.
 */

import { createDbClient } from "@/db/client";
import {
  applyStaffPasswordCredential,
  parseStaffPasswordCredentialArgs,
  readRotationPassword,
} from "@/lib/staff/staff-password-credential";

import { assertConfirmedDatabaseHost } from "./agent-operator-cli";

function usage() {
  return [
    "Rotate or disable a staff password credential and invalidate its sessions.",
    "Never prints passwords, hashes, or session tokens. Does not touch Microsoft Entra / SSO accounts.",
    "",
    "  npm run staff:rotate-password-credential -- --database-host <host> --email <staff@example.test> --action rotate [--audit]",
    "  npm run staff:rotate-password-credential -- --database-host <host> --email <staff@example.test> --action disable [--audit]",
    "",
    "Rotate reads the new password from QOS_STAFF_PASSWORD_ROTATION only. Do not pass a password flag.",
  ].join("\n");
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.length === 0) {
    console.log(usage());
    return;
  }

  const command = parseStaffPasswordCredentialArgs(argv);
  assertConfirmedDatabaseHost(command.databaseHost);
  const newPassword =
    command.action === "rotate" ? readRotationPassword(process.env) : undefined;

  const { db, sql } = createDbClient();
  try {
    const result = await applyStaffPasswordCredential(db, {
      email: command.email,
      action: command.action,
      newPassword,
      audit: command.audit,
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Operator command refused.");
  process.exitCode = 1;
});
