import { readFile } from "node:fs/promises";
import { createAdminDbClient } from "@/db/client";
import { migratePilotRoutes } from "@/lib/payments-settings/pilot-import";

async function main() {
  const [file, flag, digest, actor, ...extra] = process.argv.slice(2);
  if (!file || extra.length || (flag !== undefined && (flag !== "--apply" || !digest || !actor))) {
    throw new Error("Expected a route file and optional --apply <preview digest> <actor>");
  }
  const request: unknown = JSON.parse(await readFile(file, "utf8"));
  const { db, sql } = createAdminDbClient();
  try {
    const result = await migratePilotRoutes(db, request, process.env, flag ? { digest, actor } : undefined);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ready) process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

main().catch(() => {
  // Database errors can contain merchant values and connection strings.
  console.error("Routing operation failed. Check the Development input, migration, permissions and preview digest.");
  process.exitCode = 1;
});
