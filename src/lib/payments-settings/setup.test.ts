import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { matchesSetup } from "@/components/portal/payment-setup/setup-client";
import { GET, POST } from "@/app/api/tenants/[tenantId]/storefronts/[storefrontPublicId]/payment-settings/setup/route";
import {
  staffIdentities, staffMemberships, storefrontDomains, storefrontPaymentMerchants,
  storefrontPaymentRoutes, storefrontPaymentSettings, storefronts,
} from "@/db/schema";
import { hasIntegrationDatabase, integrationDatabaseUrl, resetAndMigrate } from "@/db/test-utils";
import { defaultStorefrontDraftConfig } from "@/lib/storefront/default-theme";
import { createStorefront } from "@/lib/storefront/storefronts";
import { flowerTenantFixture, quotesTenantFixture } from "@/lib/tenant/fixtures";
import { createTenantHierarchy } from "@/lib/tenant/repository";
import { defaultTenantPaymentSettings, findPublicPaymentSettingsLeaks } from "./contract";
import { FIXTURE_SHARED_ENV, FIXTURE_STORES } from "./fixture-builder";
import { publishStorefrontPaymentSettingsAsAdministrator, saveStorefrontPaymentSettingsDraftAsAdministrator } from "./repository";
import * as payments from "@/lib/payments-service/client";
import { withTenantContext } from "@/lib/tenant/context";
import { switchPaymentRoute, type PaymentSetup } from "./setup";

const auth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/staff/auth", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/staff/auth")>(), requireStaffIdentity: auth,
}));

const integration = hasIntegrationDatabase() ? describe : describe.skip;
integration("payment setup · tenant administrator", () => {
  let connection: Awaited<ReturnType<typeof resetAndMigrate>>;
  const stores: Record<string, { tenantId: string; storefrontPublicId: string }> = {};
  const urls = (name: string) => ({
    returnUrl: "https://" + name + ".dev.qosapp.com/checkout/success",
    cancelUrl: "https://" + name + ".dev.qosapp.com/checkout/cancelled",
  });
  const basis = { locationPublicId: "loc_quotes_hbz", configVersion: 0, routeVersion: 3 };
  const tenant = defaultTenantPaymentSettings();
  tenant.checkoutCopy.overrides["action.continueToPayment"] = { en: "Pay at Quotes" };
  const proposal = { basis, tenant, expectedDraftRevision: 0, action: "check", ...urls("quotes") };

  beforeAll(async () => {
    vi.stubEnv("DATABASE_URL", integrationDatabaseUrl);
    for (const [key, value] of Object.entries(FIXTURE_SHARED_ENV)) vi.stubEnv(key, value);
    vi.stubEnv("PAYMENTS_SERVICE_EVENT_SIGNING_SECRET", "whsec_" + Buffer.alloc(32, 1).toString("base64"));
    connection = await resetAndMigrate();
    const { db } = connection;
    for (const fixture of FIXTURE_STORES.filter(f => f.key !== "unregistered")) {
      const { key, tenantPublicId, storefrontPublicId } = fixture;
      const input = key === "quotes" ? quotesTenantFixture() : flowerTenantFixture();
      input.tenant.publicId = tenantPublicId;
      input.location.publicId = key === "quotes" ? basis.locationPublicId : "loc_al-warqaa_a8e66638";
      const hierarchy = await createTenantHierarchy(db, input);
      const tenantId = hierarchy.tenant.id;
      stores[key] = { tenantId, storefrontPublicId };
      const store = await createStorefront(db, tenantId, {
        brandPublicId: hierarchy.brand.publicId, internalName: key, slug: key, defaultLocale: "en",
        supportedLocales: ["en", "ar"], draftConfig: defaultStorefrontDraftConfig("hospitality"),
        locationPublicIds: [hierarchy.location.publicId],
      });
      const [row] = await db.update(storefronts).set({ publicId: storefrontPublicId, status: "active" })
        .where(eq(storefronts.publicId, store.publicId)).returning();
      const scope = { tenantId, storefrontId: row.id };
      await db.insert(storefrontDomains).values({
        ...scope, hostname: key + ".dev.qosapp.com", domainType: "platform_subdomain", lifecycleStatus: "active",
      });
      const suffix = key === "quotes" ? "1" : "2";
      await db.insert(storefrontPaymentMerchants).values({
        ...scope, merchantKey: key, merchantReference: "example-" + key,
        applicationId: FIXTURE_SHARED_ENV.PAYMENTS_SERVICE_APPLICATION_ID!,
        merchantId: "00000000-0000-4000-8000-00000000000" + suffix,
      });
      await db.insert(storefrontPaymentRoutes).values({
        ...scope, routeVersion: 3, bindingVersion: 2, processingOwner: "payments_service",
        publishedBy: key + "-admin", providerAccountId: "00000000-0000-4000-8000-00000000001" + suffix,
        policy: {
          publication: {
            bindingId: "00000000-0000-4000-8000-00000000002" + suffix,
            destinationId: "00000000-0000-4000-8000-000000000030",
            inboxUrl: "https://api.fixture.invalid/api/webhooks/payments",
            methods: ["card"], currencies: ["AED"], capabilities: ["hosted_redirect", "partial_refund"],
            operations: ["initiate", "authenticate_callback", "retrieve", "reconcile", "refund"],
          },
          ...urls(key), schemaVersion: 1, environment: "sandbox", provider: "stripe", currency: "AED",
          locationPublicIds: [hierarchy.location.publicId], redirectAllowlist: ["checkout.stripe.com"],
          hostedCheckout: true, card: true, refunds: true, partialRefunds: true,
        },
      });
      for (const role of ["administrator", "user"] as const) {
        const subject = key + (role === "administrator" ? "-admin" : "-user");
        const [identity] = await db.insert(staffIdentities)
          .values({ providerSubject: subject, email: subject + "@example.test" }).returning();
        await db.insert(staffMemberships).values({ tenantId, staffIdentityId: identity.id, role });
      }
    }
  }, 180_000);

  afterAll(async () => {
    await connection?.sql.end({ timeout: 5 });
    vi.unstubAllEnvs();
  });

  async function call(store: string, actor: string, body?: unknown, other?: string) {
    auth.mockResolvedValue({ subject: actor });
    const params = Promise.resolve({ ...stores[store], storefrontPublicId: stores[other ?? store].storefrontPublicId });
    const method = body ? "POST" : "GET";
    const request = new Request("http://localhost/preview", { method, body: JSON.stringify(body) });
    const response = await (body ? POST : GET)(request, { params });
    expect(response.headers.get("cache-control")).toContain("no-store");
    return { status: response.status, data: await response.json() };
  }

  it("rejects a non-admin, a different tenant and a mismatched storefront", async () => {
    for (const body of [undefined, proposal]) {
      expect((await call("quotes", "quotes-user", body)).status).toBe(403);
      expect((await call("quotes", "azur-admin", body)).status).toBe(403);
      expect((await call("quotes", "quotes-admin", body, "azur")).status).toBe(404);
    }
  });

  it.each(["quotes", "azur"])("uses only %s's recorded account, publication and history", async store => {
    const { status, data } = await call(store, store + "-admin");
    expect(status).toBe(200);
    const setup = data as PaymentSetup;
    expect(matchesSetup(setup.current.scope, setup)).toBe(true);
    expect(setup.connection).toMatchObject({ bindingVersion: 2, inboxConfigured: true, applicationMatches: true });
    expect(setup.current.operator).toMatchObject({ merchantReference: "example-" + store, routeVersion: 3 });
    expect(setup.history.route?.by).toBe(store + "-admin@example.test");
    expect(JSON.stringify(data)).not.toMatch(/whsec_|TOKEN_SCOPE|@Microsoft.KeyVault/);
    expect(findPublicPaymentSettingsLeaks(setup.publicPreview)).toEqual([]);
  });

  it("refuses stale, unauthorized and unsupported preview inputs", async () => {
    for (const [change, status] of [
      [{ basis: { ...basis, configVersion: 1 } }, 409],
      [{ basis: { ...basis, routeVersion: 2 } }, 409],
      [{ expectedDraftRevision: 2 }, 409],
      [{ basis: { ...basis, locationPublicId: "loc_al-warqaa_a8e66638" } }, 403],
      [{ ...urls("azur") }, 400], [{ cancelUrl: proposal.cancelUrl + "?next=/other" }, 400],
      [{ tenant: { ...tenant, checkoutCopy: { overrides: { "action.retry": { en: "Key whsec_example" } } } } }, 400],
      [{ currency: "USD" }, 400], [{ action: "publish" }, 400],
      [{ tenant: { ...tenant, paymentMethods: { enabled: ["apple_pay"], defaultMethod: "apple_pay" } } }, 400],
    ] as const) {
      expect((await call("quotes", "quotes-admin", { ...proposal, ...change })).status).toBe(status);
    }
  });

  it("distinguishes a valid local check from a broken inbox without echoing the setting", async () => {
    expect((await call("quotes", "quotes-admin", proposal)).data.issues).toEqual([]);
    const before = process.env.PAYMENTS_SERVICE_EVENT_SIGNING_SECRET;
    try {
      vi.stubEnv("PAYMENTS_SERVICE_EVENT_SIGNING_SECRET", "malformed-secret");
      const check = await call("quotes", "quotes-admin", proposal);
      expect(check.data.issues).toContain("Configure the signed Payments inbox.");
      expect(JSON.stringify(check.data)).not.toContain("malformed-secret");
    } finally {
      vi.stubEnv("PAYMENTS_SERVICE_EVENT_SIGNING_SECRET", before);
    }
  });

  it("rehearses a store switch and exposes a versioned design without writing a route", async () => {
    for (const action of ["check", "rollback", "activate"]) {
      const { status, data } = await call("quotes", "quotes-admin", { ...proposal, action });
      expect(status).toBe(200);
      expect(data).toMatchObject({
        currentOwner: "payments_service", proposedOwner: action === "rollback" ? "legacy_qos" : "payments_service",
        manifest: { configVersion: 1, storefrontPublicId: stores.quotes.storefrontPublicId },
      });
      expect(data.manifest.checkoutCopy.entries["action.continueToPayment"]).toMatchObject({ en: "Pay at Quotes", ar: null });
      expect(findPublicPaymentSettingsLeaks(data.manifest)).toEqual([]);
    }
    expect(await connection.db.select().from(storefrontPaymentRoutes)).toHaveLength(2);
    expect(await connection.db.select().from(storefrontPaymentSettings)).toHaveLength(0);
  });

  it("prevents a stale save when draft revisions restart after publishing", async () => {
    const { db } = connection;
    const { tenantId, storefrontPublicId } = stores.quotes;
    const save = (revision: number, pins = basis, actor = "quotes-admin") =>
      saveStorefrontPaymentSettingsDraftAsAdministrator(db, tenantId, actor, storefrontPublicId,
        { expectedDraftRevision: revision, basis: pins, tenant });
    await expect(save(0, basis, "quotes-user")).rejects.toMatchObject({ statusCode: 403 });
    await expect(save(0, { ...basis, routeVersion: 2 })).rejects.toMatchObject({ statusCode: 409 });
    await expect(save(0, { ...basis, locationPublicId: "loc_unknown" })).rejects.toMatchObject({ statusCode: 403 });
    await save(0);
    const publish = (pins = basis, revision = 1, actor = "quotes-admin") =>
      publishStorefrontPaymentSettingsAsAdministrator(db, tenantId, actor, storefrontPublicId,
        { expectedConfigVersion: 1, expectedDraftRevision: revision, basis: pins });
    await expect(publish(basis, 1, "quotes-user")).rejects.toMatchObject({ statusCode: 403 });
    await expect(publish({ ...basis, locationPublicId: "loc_al-warqaa_a8e66638" })).rejects.toMatchObject({ statusCode: 403 });
    await expect(publish({ ...basis, routeVersion: 2 })).rejects.toMatchObject({ statusCode: 409 });
    await expect(publish({ ...basis, configVersion: 1 })).rejects.toMatchObject({ statusCode: 409 });
    await expect(publish(basis, 2)).rejects.toMatchObject({ statusCode: 409 });
    await expect(publish()).resolves.toMatchObject({ draft: null, publicPreview: { configVersion: 1 } });
    await expect(publish()).rejects.toMatchObject({ statusCode: 409 });
    await save(0, { ...basis, configVersion: 1 });
    await expect(save(1)).rejects.toMatchObject({ statusCode: 409 });
    const updated = (await call("quotes", "quotes-admin")).data;
    expect(matchesSetup(updated.current.scope, updated)).toBe(true);
    expect(updated.publicPreview).toMatchObject({ configVersion: 1 });
    expect(updated.history.design.by).toBe("quotes-admin@example.test");
    expect(updated.draft).toMatchObject({ configVersion: 2, draftRevision: 1 });
    expect((await call("azur", "azur-admin")).data.draft).toBeNull();
  });

  it("isolates operator authority and keeps retries, revocation and expiry bound to the reviewed route", async () => {
    const { tenantId } = stores.azur;
    const [source] = await connection.db.select().from(storefrontPaymentRoutes)
      .where(eq(storefrontPaymentRoutes.tenantId, tenantId));
    const identity = async (subject: string) => (await connection.db.select().from(staffIdentities)
      .where(eq(staffIdentities.providerSubject, subject)))[0].id;
    const admin = await identity("azur-admin");
    const other = await identity("quotes-admin");
    const user = await identity("azur-user");
    const request = crypto.randomUUID();
    const rollback = new Error("discard test operator");
    // Only on the disposable integration DB. Roll back the role, grants and all writes.
    await expect(connection.sql.begin(async tx => {
      await tx`select set_config('qos.current_tenant_id', ${tenantId}, true)`;
      const [owner] = await tx`select session_user as login`;
      await tx`create role "route-test@example.test" login`;
      await tx`grant usage on schema qos to "route-test@example.test"`;
      await tx`grant execute on function qos.manage_route_approval(uuid,uuid,uuid,text,uuid,text,uuid)
        to "route-test@example.test"`;
      const [permissions] = await tx`select
        has_function_privilege('qos_app','qos.manage_route_approval(uuid,uuid,uuid,text,uuid,text,uuid)','EXECUTE') as issue,
        has_table_privilege('route-test@example.test','qos.payment_route_approvals','INSERT') as direct,
        has_function_privilege('route-test@example.test','qos.apply_payment_route_switch(uuid,uuid,integer,uuid,text,text)','EXECUTE') as apply`;
      expect(permissions).toMatchObject({ issue: false, direct: false, apply: false });
      const call = async (action: string, actor = admin, id: string | null = request,
        route: string | null = source.id, owner = "legacy_qos") =>
        (await tx`select qos.manage_route_approval(${tenantId},${source.storefrontId},${route},
          ${owner},${actor},${action},${id}) as result`)[0].result;
      await tx`set local session authorization "route-test@example.test"`;
      expect(await call("approve")).toBeNull();
      await tx`set local session authorization ${tx(owner.login as string)}`;
      await tx`insert into qos.payment_route_operators (tenant_id,storefront_id,login_name)
        values (${tenantId},${source.storefrontId},'route-test@example.test')`;
      await tx`set local session authorization "route-test@example.test"`;
      expect(await call("preview", admin, null, null)).toMatchObject({ state: "preview", sourceRouteId: source.id });
      expect(await call("approve", other)).toBeNull();
      expect(await call("approve", user)).toBeNull();
      expect(await call("approve", admin, request, crypto.randomUUID())).toBeNull();
      expect(await call("approve", admin, request, source.id, "payments_service")).toBeNull();
      const approval = await call("approve");
      expect(approval).toMatchObject({ state: "approved", approvalId: request });
      expect(await call("approve")).toEqual(approval);
      expect(await call("approve", admin, crypto.randomUUID())).toBeNull();
      const revoked = await call("revoke");
      expect(revoked).toMatchObject({ state: "revoked" });
      expect(await call("revoke")).toEqual(revoked);
      expect(await call("approve")).toBeNull();
      const fresh = crypto.randomUUID();
      expect(await call("approve", admin, fresh)).toMatchObject({ approvalId: fresh });
      await tx`set local session authorization ${tx(owner.login as string)}`;
      await tx`update qos.payment_route_approvals set approved_at = now() - interval '16 minutes' where id = ${fresh}`;
      await tx`set local session authorization "route-test@example.test"`;
      expect(await call("approve", admin, fresh)).toBeNull();
      await tx`set local session authorization ${tx(owner.login as string)}`;
      await tx`update qos.staff_identities set email = 'ROUTE-test@example.test' where id = ${admin}`;
      await tx`set local session authorization "route-test@example.test"`;
      expect(await call("approve", admin, crypto.randomUUID())).toBeNull();
      throw rollback;
    })).rejects.toBe(rollback);
  });

  it("requires an administrator and a fresh operator approval for each direction, preserving Quotes", async () => {
    const target = { ...stores.azur, subject: "azur-admin" };
    const { tenantId } = target;
    const azurBasis = { ...basis, locationPublicId: "loc_al-warqaa_a8e66638" };
    const env = { ...process.env, STRIPE_SECRET_KEY: ["sk", "test", "fixture"].join("_"),
      STRIPE_WEBHOOK_SECRET: "fixture", PAYMENTS_PROVIDER: "stripe", PAYMENTS_MODE: "sandbox" };
    const approve = (version: number, owner: string, expired = false) =>
      withTenantContext(connection.db, tenantId, async tx => {
        const [row] = await tx.execute<{ id: string }>(sql`
          insert into qos.payment_route_approvals
            (tenant_id, source_route_id, target_owner, administrator_subject, approved_by, approved_at)
          select tenant_id, id, ${owner}, ${target.subject}, 'operator',
            now() - ${expired ? 20 : 0} * interval '1 minute'
          from qos.storefront_payment_routes where tenant_id = ${tenantId} and route_version = ${version}
          returning id`);
        return row.id;
      });
    const apply = (input: unknown, subject = target.subject) =>
      switchPaymentRoute(connection.db, { ...target, subject }, input, env);
    const input = { action: "rollback", basis: azurBasis, expectedDraftRevision: 0,
      approvalId: await approve(3, "legacy_qos", true) };
    await expect(apply(input)).rejects.toMatchObject({ statusCode: 409 });
    input.approvalId = await approve(3, "legacy_qos");
    await expect(apply(input, "azur-user")).rejects.toMatchObject({ statusCode: 403 });
    await expect(apply(input, "quotes-admin")).rejects.toMatchObject({ statusCode: 403 });
    await expect(apply({ ...input, providerAccountId: "foreign" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(apply({ ...input, basis })).rejects.toMatchObject({ statusCode: 403 });
    await expect(apply({ ...input, expectedDraftRevision: 1 })).rejects.toMatchObject({ statusCode: 409 });
    const manifest = vi.spyOn(payments, "checkSandboxManifest").mockResolvedValue("supported");
    const comparison = vi.spyOn(payments, "checkPublication").mockResolvedValueOnce(false).mockResolvedValue(true);
    const card = vi.spyOn(payments, "checkMerchantCard").mockResolvedValueOnce("disabled").mockResolvedValue("enabled");
    try {
      const concurrent = await Promise.allSettled([apply(input), apply(input)]);
      expect(concurrent.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(manifest).not.toHaveBeenCalled();
      expect(comparison).not.toHaveBeenCalled();
      await expect(apply(input)).rejects.toMatchObject({ statusCode: 409 });
      const after = (await call("azur", "azur-admin")).data;
      expect(after.current.operator).toMatchObject({ routeVersion: 4, processingOwner: "legacy_qos" });
      const restore = { ...input, action: "activate", basis: { ...azurBasis, routeVersion: 4 },
        approvalId: await approve(4, "payments_service") };
      await expect(apply(restore)).rejects.toMatchObject({ statusCode: 400 });
      await expect(apply(restore)).rejects.toMatchObject({ statusCode: 400 });
      expect(comparison).toHaveBeenCalledWith(expect.anything(), "example-azur", expect.objectContaining({
        config_version: 2, binding_id: "00000000-0000-4000-8000-000000000022",
        success_url: urls("azur").returnUrl,
      }));
      await expect(apply(restore)).resolves.toMatchObject({ routeVersion: 5, processingOwner: "payments_service" });
      expect(card).toHaveBeenCalledWith(expect.anything(), "example-azur");
      const routes = await connection.db.select().from(storefrontPaymentRoutes)
        .where(eq(storefrontPaymentRoutes.tenantId, tenantId)).orderBy(storefrontPaymentRoutes.routeVersion);
      expect(routes.map(r => r.routeVersion)).toEqual([3, 4, 5]);
      for (const row of routes.slice(1)) expect(row).toMatchObject({
        policy: routes[0].policy, providerAccountId: routes[0].providerAccountId,
        bindingVersion: 2, publishedBy: target.subject,
      });
      expect((await call("quotes", "quotes-admin")).data.current.operator.routeVersion).toBe(3);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
