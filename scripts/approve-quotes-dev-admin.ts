import { readFileSync } from "node:fs";

import { createDbClient } from "../src/db/client";
import {
  approveQuotesRequest,
  readQuotesApproval,
} from "../src/lib/staff/quotes-dev-approval";

async function main() {
  if (process.stdin.isTTY) throw new Error("Use a private operator key pipe.");
  const input = readQuotesApproval(
    process.env,
    readFileSync(0, "utf8").trim(),
    process.argv.slice(2),
  );
  const { db, sql } = createDbClient();
  try {
    const result = await approveQuotesRequest(db, input);
    console.info(
      result === "approved"
        ? "Quotes development administrator approved for all three branches."
        : "Eligible Quotes development request. Preview only. No changes made.",
    );
  } finally {
    await sql.end();
  }
}

main().catch(() => {
  // Validation and database exceptions may contain private values.
  console.error(
    "Approval refused. Check the protected job settings and pending request.",
  );
  process.exitCode = 1;
});
