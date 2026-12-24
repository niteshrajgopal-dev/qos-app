import { ManagedIdentityCredential, OnBehalfOfCredential } from "@azure/identity";
import postgres from "postgres";

import {
  ApprovalFailure, buildApprovalBroker, delegatedVerifier, publicationReader,
  type ApprovalSettings, type BrokerDependencies, type ScopedApprovalTransaction,
} from "./route-approval-broker";

export const databaseScope = "https://ossrdbms-aad.database.windows.net/.default";

export type IndividualConnectionSettings = {
  host: string; port: number; database: string;
  ssl: { rejectUnauthorized: true; minVersion: "TLSv1.2" } | false;
};

/** Each request creates and closes its own authenticated connection. No runtime pool or service-user fallback. */
export function individualDatabase(
  options: IndividualConnectionSettings,
  delegatedToken: (assertion: string) => Promise<string>,
): BrokerDependencies["asIndividual"] {
  return async <T>(assertion: string, databaseLogin: string, run: (tx: ScopedApprovalTransaction) => Promise<T>) => {
    const password = await delegatedToken(assertion);
    if (!password || !databaseLogin) throw new ApprovalFailure(503);
    const db = postgres({
      host: options.host, port: options.port, database: options.database, username: databaseLogin,
      password, ssl: options.ssl, max: 1, connect_timeout: 10, idle_timeout: 2, prepare: false,
      onnotice: () => {},
      connection: { application_name: "qos-route-approval" },
    });
    try {
      return await db.begin(async tx => {
        await tx`set local lock_timeout = '5s'`;
        await tx`set local statement_timeout = '10s'`;
        await tx`set local idle_in_transaction_session_timeout = '15s'`;
        return await run({
          async sessionUser() {
            const [row] = await tx<{ sessionUser: string; currentUser: string }[]>`
              select session_user::text as "sessionUser", current_user::text as "currentUser"`;
            if (!row) throw new ApprovalFailure(503);
            return row;
          },
          async setTenant(tenantId) {
            await tx`select set_config('qos.current_tenant_id', ${tenantId}, true)`;
          },
          async manage(input) {
            const [row] = await tx<{ result: unknown }[]>`select qos.manage_route_approval(
              ${input.tenantId}::uuid, ${input.storefrontId}::uuid, ${input.sourceRouteId}::uuid,
              ${input.targetOwner}::text, ${input.administratorId}::uuid,
              ${input.action}::text, ${input.requestId}::uuid
            ) as result`;
            return row?.result ?? null;
          },
        });
      }) as T;
    } finally {
      // Even on failed/ambiguous commit, never retain an individual token or a connection.
      await db.end({ timeout: 3 });
    }
  };
}

export function productionApprovalBroker(settings: ApprovalSettings) {
  const reader = new ManagedIdentityCredential({ clientId: settings.paymentsReaderIdentity });
  const asIndividual = individualDatabase({
    host: "psql-qos-dev.postgres.database.azure.com", port: 5432, database: "qos_db",
    ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
  }, async assertion => {
    const credential = new OnBehalfOfCredential({
      tenantId: settings.tenant, clientId: settings.client,
      clientSecret: settings.oboSecret, userAssertionToken: assertion,
    });
    const result = await credential.getToken(databaseScope, { abortSignal: AbortSignal.timeout(10000) });
    if (!result?.token || result.expiresOnTimestamp <= Date.now()) throw new ApprovalFailure(503);
    return result.token;
  });
  return buildApprovalBroker(settings, {
    verify: delegatedVerifier(settings),
    verifyPublication: publicationReader(settings, async () => {
      const result = await reader.getToken("api://" + settings.paymentsAdminAudience + "/.default",
        { abortSignal: AbortSignal.timeout(10000) });
      if (!result?.token || result.expiresOnTimestamp <= Date.now()) throw new ApprovalFailure(503);
      return result.token;
    }),
    asIndividual,
  });
}
