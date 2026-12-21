// Development operator only. Never deploy with the portal or share its database pool.
import { AzureCliCredential } from "@azure/identity";
import postgres from "postgres";
import { z } from "zod";

const uuid = z.uuid().transform(value => value.toLowerCase());
const scope = {
  tenantId: uuid, storefrontId: uuid, administratorId: uuid,
  targetOwner: z.enum(["legacy_qos", "payments_service"]),
};
const request = z.discriminatedUnion("action", [
  z.strictObject({ ...scope, action: z.literal("preview") }),
  z.strictObject({ ...scope, action: z.literal("approve"), sourceRouteId: uuid, requestId: uuid }),
  z.strictObject({ ...scope, action: z.literal("revoke"), sourceRouteId: uuid, requestId: uuid }),
]);

async function main() {
  const login = z.email().max(63).parse(process.env.QOS_OPERATOR_LOGIN);
  if (process.env.QOS_ENVIRONMENT !== "dev" || process.argv.length !== 3) throw new Error();
  const input = request.parse(JSON.parse(process.argv[2]));
  const credential = new AzureCliCredential();
  const db = postgres({
    host: "psql-qos-dev.postgres.database.azure.com", port: 5432, database: "qos_db",
    username: login, ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    password: async () => (await credential.getToken("https://ossrdbms-aad.database.windows.net/.default")).token,
    max: 1, connect_timeout: 15, onnotice: () => {},
  });
  try {
    const result = await db.begin(async tx => {
      await tx`set local lock_timeout = '5s'`;
      await tx`set local statement_timeout = '10s'`;
      await tx`select set_config('qos.current_tenant_id', ${input.tenantId}, true)`;
      const [row] = await tx`select qos.manage_route_approval(
        ${input.tenantId}, ${input.storefrontId},
        ${input.action === "preview" ? null : input.sourceRouteId},
        ${input.targetOwner}, ${input.administratorId}, ${input.action},
        ${input.action === "preview" ? null : input.requestId}
      ) as result`;
      if (!row?.result) throw new Error();
      return row.result;
    });
    console.log(JSON.stringify(result));
  } finally {
    await db.end({ timeout: 3 });
  }
}

main().catch(() => {
  console.error("Approval command unconfirmed. Check scope and preview again. Retry only with the original request ID.");
  process.exitCode = 1;
});
