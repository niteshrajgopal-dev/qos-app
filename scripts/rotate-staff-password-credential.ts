/**
 * Operator-run staff password credential rotation and disable.
 * Uses DATABASE_URL + --database-host only; never loads a local env file.
 * The helper switches to the restricted qos_app role inside its transaction.
 * Never pass or print a password, hash, or session token.
 */

import { createDbClient } from "@/db/client";
import {
  applyStaffPasswordCredential,
  parseStaffPasswordCredentialArgs,
  readRotationPassword,
  StaffPasswordCredentialError,
} from "@/lib/staff/staff-password-credential";

import { assertConfirmedDatabaseHost } from "./agent-operator-cli";

function usage() {
  return [
    "Rotate or disable a staff password credential and invalidate its sessions.",
    "Never prints passwords, hashes, or session tokens. Does not touch Microsoft Entra / SSO accounts.",
    "",
    "  npm run staff:rotate-password-credential -- --database-host <host> --email <staff@example.test> --action rotate [--audit] < password-file",
    "  npm run staff:rotate-password-credential -- --database-host <host> --email <staff@example.test> --action disable [--audit]",
    "",
    "Rotate reads the new password (12-128 characters, used exactly as given) from a",
    "non-interactive stdin pipe, or from QOS_STAFF_PASSWORD_ROTATION when set.",
    "Never pass a password as a flag or argument.",
  ].join("\n");
}

async function readPipedStdin() {
  if (process.stdin.isTTY) {
    return undefined;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.length === 0) {
    console.log(usage());
    return;
  }

  const command = parseStaffPasswordCredentialArgs(argv);
  try {
    assertConfirmedDatabaseHost(command.databaseHost);
  } catch {
    throw new StaffPasswordCredentialError(
      "DATABASE_URL must be set and its host must match --database-host.",
    );
  }
  const newPassword =
    command.action === "rotate"
      ? readRotationPassword(
          process.env,
          process.env.QOS_STAFF_PASSWORD_ROTATION
            ? undefined
            : await readPipedStdin(),
        )
      : undefined;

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
  // Raw messages can echo argv (parseArgs quotes unexpected arguments, which
  // may be a mistyped password) or database details. Only print messages this
  // command wrote itself.
  console.error(
    error instanceof StaffPasswordCredentialError
      ? `Operator command refused: ${error.message}`
      : "Operator command refused. Check the arguments with --help and the database connection; details are withheld.",
  );
  process.exitCode = 1;
});
