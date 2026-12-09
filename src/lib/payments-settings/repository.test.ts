import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { GET as publicSettingsGET } from "@/app/api/public/storefronts/[storefrontPublicId]/payment-settings/route";
import { GET as adminSettingsGET } from "@/app/api/tenants/[tenantId]/storefronts/[storefrontPublicId]/payment-settings/route";
import { PUT as adminDraftPUT } from "@/app/api/tenants/[tenantId]/storefronts/[storefrontPublicId]/payment-settings/draft/route";
import { POST as adminPublishPOST } from "@/app/api/tenants/[tenantId]/storefronts/[storefrontPublicId]/payment-settings/publish/route";
import { staffIdentities, staffMemberships, storefronts, tenantAuditEvents } from "@/db/schema";
import { hasIntegrationDatabase, integrationDatabaseUrl, resetAndMigrate } from "@/db/test-utils";
import {
  defaultTenantPaymentSettings,
  findPublicPaymentSettingsLeaks,
} from "@/lib/payments-settings/contract";
import { FIXTURE_SHARED_ENV } from "@/lib/payments-settings/fixture-builder";
import { defaultStorefrontDraftConfig } from "@/lib/storefront/default-theme";
import { createStorefront } from "@/lib/storefront/storefronts";
import { flowerTenantFixture, quotesTenantFixture } from "@/lib/tenant/fixtures";
import { createTenantHierarchy } from "@/lib/tenant/repository";

const staffMocks = vi.hoisted(() => ({ requireStaffIdentity: vi.fn() }));

vi.mock("@/lib/staff/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/staff/auth")>();
  return { ...actual, requireStaffIdentity: staffMocks.requireStaffIdentity };
});

const integrationDescribe = hasIntegrationDatabase() ? describe : describe.skip;

const QUOTES_ENV: Record<string, string> = {
  ...(FIXTURE_SHARED_ENV as Record<string, string>),
  PAYMENTS_QUOTES_MERCHANT_REFERENCE: "example-quotes-merchant-reference",
  PAYMENTS_QUOTES_EVENT_MERCHANT_ID: "00000000-0000-4000-8000-000000000001",
  PAYMENTS_QUOTES_RETURN_URL: "https://quotes.dev.qosapp.com/checkout/success",
  PAYMENTS_QUOTES_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancelled",
};

interface Json {
  [key: string]: Json;
}

integrationDescribe("storefront payment settings routes (QOS-243)", () => {
  let connection: Awaited<ReturnType<typeof resetAndMigrate>>;
  let quotesTenantId: string;
  let flowerTenantId: string;
  let flowerStorefrontPublicId: string;
  let quotesLocationPublicId: string;
  const QUOTES_STOREFRONT = "stf_quotes_e748d7fc";

  async function addStaff(tenantId: string, subject: string, role: "administrator" | "user") {
    const [identity] = await connection.db
      .insert(staffIdentities)
      .values({ providerSubject: subject, email: subject })
      .returning();
    await connection.db.insert(staffMemberships).values({ tenantId, staffIdentityId: identity.id, role });
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl;
    Object.assign(process.env, QUOTES_ENV);
    connection = await resetAndMigrate();
    const { db } = connection;

    const quotes = await createTenantHierarchy(db, quotesTenantFixture());
    const flower = await createTenantHierarchy(db, flowerTenantFixture());
    quotesTenantId = quotes.tenant.id;
    flowerTenantId = flower.tenant.id;
    quotesLocationPublicId = quotes.location.publicId;

    const quotesStorefront = await createStorefront(db, quotesTenantId, {
      brandPublicId: quotes.brand.publicId,
      internalName: "Quotes settings",
      slug: "quotes-settings",
      defaultLocale: "en",
      supportedLocales: ["en", "ar"],
      draftConfig: defaultStorefrontDraftConfig("hospitality"),
      locationPublicIds: [quotes.location.publicId],
    });
    await db.update(storefronts).set({ publicId: QUOTES_STOREFRONT }).where(eq(storefronts.publicId, quotesStorefront.publicId));

    const flowerStorefront = await createStorefront(db, flowerTenantId, {
      brandPublicId: flower.brand.publicId,
      internalName: "Flower settings",
      slug: "flower-settings",
      defaultLocale: "en",
      supportedLocales: ["en"],
      draftConfig: defaultStorefrontDraftConfig("generic_retail"),
      locationPublicIds: [flower.location.publicId],
    });
    flowerStorefrontPublicId = flowerStorefront.publicId;

    await addStaff(quotesTenantId, "admin.quotes@test", "administrator");
    await addStaff(quotesTenantId, "user.quotes@test", "user");
    await addStaff(flowerTenantId, "admin.flower@test", "administrator");
  }, 180_000);

  afterAll(async () => {
    for (const name of [...Object.keys(QUOTES_ENV), "PAYMENTS_PILOT_QUOTES_ENABLED"]) {
      delete process.env[name];
    }
    await connection.sql.end({ timeout: 5 });
  });

  afterEach(() => {
    delete process.env.PAYMENTS_PILOT_QUOTES_ENABLED;
    staffMocks.requireStaffIdentity.mockReset();
  });

  function as(subject: string) {
    staffMocks.requireStaffIdentity.mockResolvedValue({ subject });
  }

  async function readPublic(storefrontPublicId: string, query = "contractVersion=1") {
    const response = await publicSettingsGET(
      new Request(`http://localhost/api/public/storefronts/${storefrontPublicId}/payment-settings?${query}`),
      { params: Promise.resolve({ storefrontPublicId }) },
    );
    return { status: response.status, headers: response.headers, body: (await response.json()) as Json };
  }

  const params = (tenantId: string, storefrontPublicId = QUOTES_STOREFRONT) => ({
    params: Promise.resolve({ tenantId, storefrontPublicId }),
  });

  async function readAdmin(tenantId: string, storefrontPublicId = QUOTES_STOREFRONT) {
    const response = await adminSettingsGET(new Request("http://localhost/admin"), params(tenantId, storefrontPublicId));
    return { status: response.status, body: (await response.json()) as Json };
  }

  async function saveDraft(tenantId: string, body: unknown, storefrontPublicId = QUOTES_STOREFRONT) {
    const response = await adminDraftPUT(
      new Request("http://localhost/admin", { method: "PUT", body: JSON.stringify(body) }),
      params(tenantId, storefrontPublicId),
    );
    return { status: response.status, body: (await response.json()) as Json };
  }

  async function publish(tenantId: string, body: unknown) {
    const response = await adminPublishPOST(
      new Request("http://localhost/admin", { method: "POST", body: JSON.stringify(body) }),
      params(tenantId),
    );
    return { status: response.status, body: (await response.json()) as Json };
  }

  it("serves defaults to existing storefronts without a session, keyed by storefront only", async () => {
    const quotes = await readPublic(QUOTES_STOREFRONT);
    expect(quotes.status).toBe(200);
    expect(quotes.headers.get("cache-control")).toBe("public, max-age=60, stale-while-revalidate=60");
    expect(quotes.body.paymentSettings).toMatchObject({
      contractVersion: 1,
      storefrontPublicId: QUOTES_STOREFRONT,
      configVersion: 0,
      registration: "registered",
      locations: [{ locationPublicId: quotesLocationPublicId, processingOwner: "legacy_qos", checkoutAvailable: true }],
      hostedCheckout: {
        returnUrl: "https://quotes.dev.qosapp.com/checkout/success",
        cancelUrl: "https://quotes.dev.qosapp.com/checkout/cancelled",
      },
      paymentMethods: { defaultMethod: "card" },
    });
    expect(findPublicPaymentSettingsLeaks(quotes.body)).toEqual([]);

    process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "true";
    expect((await readPublic(QUOTES_STOREFRONT)).body.paymentSettings.locations[0].processingOwner).toBe(
      "payments_service",
    );

    const flower = await readPublic(flowerStorefrontPublicId);
    expect(flower.body.paymentSettings).toMatchObject({
      registration: "unregistered",
      hostedCheckout: { returnUrl: null, cancelUrl: null },
      locations: [{ processingOwner: "legacy_qos" }],
    });
    expect(findPublicPaymentSettingsLeaks(flower.body)).toEqual([]);
  });

  it("rejects missing and unsupported public contract versions and unknown storefronts", async () => {
    expect(await readPublic(QUOTES_STOREFRONT, "")).toMatchObject({ status: 400, body: { field: "contractVersion" } });
    expect(await readPublic(QUOTES_STOREFRONT, "contractVersion=2")).toMatchObject({
      status: 406,
      body: { supportedContractVersions: [1] },
    });
    expect((await readPublic("stf_missing")).status).toBe(404);
  });

  it("lets staff read, and only administrators write, the tenant section", async () => {
    as("user.quotes@test");
    const view = await readAdmin(quotesTenantId);
    expect(view.status).toBe(200);
    expect(view.body.paymentSettings).toMatchObject({
      storefrontPublicId: QUOTES_STOREFRONT,
      editableSections: ["tenant"],
      draft: null,
      current: {
        configVersion: 0,
        state: "default",
        scope: { tenantPublicId: "ten_quotes_dev", authorizedBranches: { mode: "any_bound_branch" } },
        operator: {
          registration: "registered",
          merchantId: "00000000-0000-4000-8000-000000000001",
          merchantReference: "example-quotes-merchant-reference",
        },
      },
    });
    expect(findPublicPaymentSettingsLeaks(view.body.paymentSettings.publicPreview)).toEqual([]);

    const refused = await saveDraft(quotesTenantId, { expectedDraftRevision: 0, tenant: defaultTenantPaymentSettings() });
    expect(refused.status).toBe(403);
  });

  it("refuses cross-tenant writes and any attempt to override the tenant, storefront or operator section", async () => {
    as("admin.flower@test");
    expect((await readAdmin(quotesTenantId)).status).toBe(403);
    expect((await saveDraft(quotesTenantId, { expectedDraftRevision: 0, tenant: defaultTenantPaymentSettings() })).status).toBe(403);
    expect(
      (await saveDraft(flowerTenantId, { expectedDraftRevision: 0, tenant: defaultTenantPaymentSettings() }, QUOTES_STOREFRONT)).status,
    ).toBe(404);

    as("admin.quotes@test");
    for (const field of ["tenantPublicId", "storefrontPublicId", "tenantId", "operator", "configVersion"]) {
      const refused = await saveDraft(quotesTenantId, {
        expectedDraftRevision: 0,
        tenant: defaultTenantPaymentSettings(),
        [field]: field === "operator" ? { merchantId: "00000000-0000-4000-8000-000000000002" } : "ten_azur-caf_4a4b1b59",
      });
      expect(refused).toMatchObject({ status: 400, body: { field } });
    }
    for (const field of ["merchantId", "processingOwner", "returnUrl", "capabilities"]) {
      const refused = await saveDraft(quotesTenantId, {
        expectedDraftRevision: 0,
        tenant: { ...defaultTenantPaymentSettings(), [field]: "x" },
      });
      expect(refused).toMatchObject({ status: 400, body: { field: `tenant.${field}` } });
    }
    expect((await readAdmin(quotesTenantId)).body.paymentSettings.draft).toBeNull();
  });

  it("publishes a draft as an immutable config version that public reads switch to only after publish", async () => {
    as("admin.quotes@test");
    const tenant = {
      ...defaultTenantPaymentSettings(),
      checkoutCopy: { overrides: { "action.continueToPayment": { en: "Continue to secure payment" } } },
      branding: { buttonBackground: "#14532D", buttonText: "#FFFFFF", cornerRadius: "large" },
    };

    const draft = await saveDraft(quotesTenantId, { expectedDraftRevision: 0, tenant });
    expect(draft.status).toBe(200);
    expect(draft.body.paymentSettings.draft).toMatchObject({ configVersion: 1, draftRevision: 1, tenant });
    expect((await readPublic(QUOTES_STOREFRONT)).body.paymentSettings.configVersion).toBe(0);

    expect((await saveDraft(quotesTenantId, { expectedDraftRevision: 0, tenant })).status).toBe(409);
    const revised = await saveDraft(quotesTenantId, { expectedDraftRevision: 1, tenant });
    expect(revised.body.paymentSettings.draft).toMatchObject({ configVersion: 1, draftRevision: 2 });

    expect((await publish(quotesTenantId, { expectedConfigVersion: 1, expectedDraftRevision: 1 })).status).toBe(409);
    expect(
      (await publish(quotesTenantId, { expectedConfigVersion: 1, expectedDraftRevision: 2, tenantPublicId: "x" })).status,
    ).toBe(400);
    const published = await publish(quotesTenantId, { expectedConfigVersion: 1, expectedDraftRevision: 2 });
    expect(published.status).toBe(200);
    expect(published.body.paymentSettings).toMatchObject({
      draft: null,
      current: { configVersion: 1, state: "published", tenant },
    });

    const publicRead = await readPublic(QUOTES_STOREFRONT);
    expect(publicRead.body.paymentSettings).toMatchObject({
      configVersion: 1,
      branding: { buttonBackground: "#14532D", buttonText: "#FFFFFF", cornerRadius: "large" },
      checkoutCopy: {
        entries: { "action.continueToPayment": { en: "Continue to secure payment", ar: null } },
      },
    });

    const next = await saveDraft(quotesTenantId, { expectedDraftRevision: 0, tenant: defaultTenantPaymentSettings() });
    expect(next.body.paymentSettings.draft).toMatchObject({ configVersion: 2, draftRevision: 1 });
    expect((await readPublic(QUOTES_STOREFRONT)).body.paymentSettings.configVersion).toBe(1);

    const audit = await connection.db
      .select({ action: tenantAuditEvents.action, entityVersion: tenantAuditEvents.entityVersion })
      .from(tenantAuditEvents)
      .where(eq(tenantAuditEvents.tenantId, quotesTenantId));
    expect(audit.filter((event) => event.action.startsWith("storefront.payment_settings."))).toEqual([
      { action: "storefront.payment_settings.draft_save", entityVersion: 1 },
      { action: "storefront.payment_settings.draft_save", entityVersion: 1 },
      { action: "storefront.payment_settings.publish", entityVersion: 1 },
      { action: "storefront.payment_settings.draft_save", entityVersion: 2 },
    ]);
  });
});
