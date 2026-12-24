import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { expect, it } from "vitest";

import { buildApprovalBroker, type ApprovalSettings } from "./route-approval-broker";
import { individualDatabase } from "./route-approval-transport";

// Never rehearse against Development, a private server, or another database.
// CI supplies this disposable PostgreSQL service. The test creates its own DB.
const disposable = process.env.CI === "true" &&
  process.env.TEST_DATABASE_URL === "postgresql://qos:qos@localhost:5432/qos";

it.skipIf(!disposable)("uses a real individual PostgreSQL session with 0069–0071 and restricted grants", async () => {
  const admin = postgres("postgresql://qos:qos@localhost:5432/qos", { max: 1 });
  const suffix = randomUUID().replaceAll("-", "");
  const name = "route_approval_" + suffix;
  // The identifier helper splits dotted names. Quote this UUID-derived fixture role as one identifier throughout.
  const user = "operator_" + suffix + "@example.invalid";
  // Test-only random password, not an Entra token. Live OBO verification is a separate gate.
  const password = "fixture-" + randomUUID();
  let db: ReturnType<typeof postgres> | undefined;
  let databaseCreated = false, roleCreated = false, appCreated = false;
  try {
    await admin`create database ${admin(name)}`;
    databaseCreated = true;
    // Generated identifiers and UUID-only password; no untrusted input in DDL.
    await admin.unsafe(`CREATE ROLE "${user}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${password}'`);
    roleCreated = true;
    const existing = await admin`select 1 from pg_roles where rolname = 'qos_app'`;
    if (!existing.length) {
      await admin`create role qos_app nologin`;
      appCreated = true;
    }
    db = postgres({ host: "localhost", port: 5432, database: name, username: "qos", password: "qos", max: 1 });
    await db.unsafe(`
      CREATE SCHEMA qos;
      REVOKE ALL ON SCHEMA qos FROM PUBLIC;
      CREATE TABLE qos.tenants(id uuid PRIMARY KEY, status text, base_currency text);
      CREATE TABLE qos.storefronts(id uuid PRIMARY KEY, tenant_id uuid NOT NULL, status text, UNIQUE(tenant_id,id));
      CREATE TABLE qos.staff_identities(id uuid PRIMARY KEY, provider_subject text, email text);
      CREATE TABLE qos.staff_memberships(tenant_id uuid, staff_identity_id uuid, status text, role text);
      CREATE TABLE qos.storefront_checkout_payment_attempts(tenant_id uuid, basket_id uuid, quote_id uuid,
        processing_owner text, payments_merchant_key text, payments_merchant_reference text,
        business_payment_key text, payments_idempotency_key text, return_url text, cancel_url text);
    `);
    for (const path of ["0069_storefront_payment_routes.sql", "0070_payment_route_switches.sql", "0071_payment_route_operator.sql"]) {
      const migration = await readFile("drizzle/" + path, "utf8");
      await db.begin(async tx => {
        for (const statement of migration.split("--> statement-breakpoint"))
          if (statement.trim()) await tx.unsafe(statement);
      });
    }
    const scopes = Array.from({ length: 2 }, (_, i) => ({
      routeId: randomUUID(), applicationId: randomUUID(), merchantId: randomUUID(), merchantReference: "fixture-" + i,
      tenantId: randomUUID(), storefrontId: randomUUID(), administratorId: randomUUID(), administratorLabel: "Fixture admin " + i,
    }));
    const accounts = scopes.map(() => randomUUID());
    const policy = { schemaVersion: 1, environment: "sandbox", provider: "stripe", currency: "AED", card: true, hostedCheckout: true };
    for (const [i, scope] of scopes.entries()) {
      await db`insert into qos.tenants values (${scope.tenantId}, 'active', 'AED')`;
      await db`insert into qos.storefronts values (${scope.storefrontId}, ${scope.tenantId}, 'active')`;
      await db`insert into qos.staff_identities values (${scope.administratorId}, ${"subject-" + i}, ${"admin" + i + "@example.invalid"})`;
      await db`insert into qos.staff_memberships values (${scope.tenantId}, ${scope.administratorId}, 'active', 'administrator')`;
      await db`insert into qos.storefront_payment_merchants values (${scope.tenantId}, ${scope.storefrontId},
        ${scope.applicationId}, ${scope.merchantId}, ${"fixture_" + i}, ${scope.merchantReference})`;
      await db`insert into qos.storefront_payment_routes (tenant_id,storefront_id,route_version,provider_account_id,
        binding_version,processing_owner,policy,published_by) values (${scope.tenantId}, ${scope.storefrontId}, 5,
        ${accounts[i]}, 2, 'payments_service', ${db.json(policy)}, 'fixture')`;
    }
    // Grant only the operator command and scope to the first fixture store.
    await db.unsafe(`grant usage on schema qos to "${user}"`);
    await db.unsafe(`grant execute on function qos.manage_route_approval(uuid,uuid,uuid,text,uuid,text,uuid) to "${user}"`);
    await db`insert into qos.payment_route_operators values (${scopes[0].tenantId}, ${scopes[0].storefrontId}, ${user})`;
    const operator = { oid: randomUUID(), login: user, routeIds: scopes.map(s => s.routeId) };
    const settings: ApprovalSettings = {
      environment: "development-fixture", tenant: randomUUID(), client: randomUUID(), studioClient: randomUUID(),
      paymentsReaderIdentity: randomUUID(), paymentsAdminAudience: randomUUID(), paymentsAdminOrigin: "https://fixture.invalid",
      scopes, operators: [operator], oboSecret: "fixture",
    };
    const asIndividual = individualDatabase({ host: "localhost", port: 5432, database: name, ssl: false }, async () => password);
    const broker = buildApprovalBroker(settings, {
      verify: async () => ({ oid: operator.oid, expiresAt: Date.now() + 180000 }),
      verifyPublication: async () => {}, asIndividual,
    });
    function request(i: number) {
      const s = scopes[i];
      return { action: "preview", routeId: s.routeId, applicationId: s.applicationId, merchantId: s.merchantId,
        merchantReference: s.merchantReference, providerAccountId: accounts[i], bindingVersion: 2, revision: 4,
        environment: settings.environment, targetOwner: "legacy_qos", requestId: randomUUID() };
    }
    const auth = "Bearer header.payload.signature";
    const previewBody = request(0);
    const preview = await broker(auth, previewBody);
    expect(preview).toMatchObject({ state: "preview", routeVersion: 5, administratorId: scopes[0].administratorId });
    await expect(broker(auth, request(1))).rejects.toMatchObject({ status: 409 });
    const approve = { ...previewBody, action: "approve", sourceRouteId: preview.sourceRouteId,
      routeVersion: preview.routeVersion, administratorId: preview.administratorId };
    const issued = await broker(auth, approve);
    expect(issued).toMatchObject({ state: "approved", requestId: previewBody.requestId });
    expect(await broker(auth, approve)).toEqual(issued);
    const records = await db`select id, approved_by from qos.payment_route_approvals`;
    expect(records).toEqual([{ id: previewBody.requestId, approved_by: user }]);
    // Direct table access and route execution are deliberately absent from the login.
    const individual = postgres({ host: "localhost", port: 5432, database: name, username: user, password, max: 1 });
    try {
      await expect(individual`select * from qos.payment_route_approvals`).rejects.toMatchObject({ code: "42501" });
      await expect(individual`select qos.apply_payment_route_switch(null,null,null,null,null,null)`).rejects.toMatchObject({ code: "42501" });
    } finally { await individual.end(); }
    await db`update qos.staff_memberships set status = 'inactive' where tenant_id = ${scopes[0].tenantId}`;
    await expect(broker(auth, approve)).rejects.toMatchObject({ status: 409 });
    const revoked = await broker(auth, { ...approve, action: "revoke" });
    expect(revoked).toMatchObject({ state: "revoked", requestId: previewBody.requestId });
    const [record] = await db`select revoked_at from qos.payment_route_approvals where id = ${previewBody.requestId}`;
    expect(record.revoked_at).not.toBeNull();
    const original = await db`select processing_owner, route_version from qos.storefront_payment_routes`;
    expect(original).toEqual(Array(2).fill({ processing_owner: "payments_service", route_version: 5 }));
  } finally {
    await db?.end({ timeout: 3 });
    if (databaseCreated) await admin`drop database ${admin(name)} with (force)`;
    if (roleCreated) await admin.unsafe(`DROP ROLE "${user}"`);
    if (appCreated) await admin`drop role qos_app`;
    await admin.end({ timeout: 3 });
  }
}, 60000);
