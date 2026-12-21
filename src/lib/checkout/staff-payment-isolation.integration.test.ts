import { randomBytes, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as staffAttemptGET } from "@/app/api/tenants/[tenantId]/checkout/payment-attempts/[paymentAttemptPublicId]/route";
import { POST as staffRefundPOST } from "@/app/api/tenants/[tenantId]/checkout/payment-attempts/[paymentAttemptPublicId]/refunds/route";
import { GET as publicAttemptGET } from "@/app/api/public/checkout/payment-attempts/[paymentAttemptPublicId]/route";
import { GET as latestReturnGET } from "@/app/api/public/checkout/payment-returns/latest/route";
import { POST as paymentsWebhookPOST } from "@/app/api/webhooks/payments/route";
import { POST as stripeWebhookPOST } from "@/app/api/webhooks/stripe/checkout/route";
import { db as appDb } from "@/db";
import {
  customerAuthUsers,
  staffIdentities,
  staffLocationScopes,
  staffMemberships,
  storefrontCheckoutPaymentAttempts,
  storefronts,
} from "@/db/schema";
import { hasIntegrationDatabase, integrationDatabaseUrl, resetAndMigrate } from "@/db/test-utils";
import {
  getCustomerAccountBasket,
  upsertCustomerAccountBasketLine,
} from "@/lib/basket/customer-basket";
import { publishDraftMenuToLocations } from "@/lib/catalogue/menu-publish";
import { createDraftMenu } from "@/lib/catalogue/menus";
import { createDraftProduct } from "@/lib/catalogue/products";
import { approveProductTranslation } from "@/lib/catalogue/translation-approval";
import { createAuthenticatedPaymentAttempt } from "@/lib/checkout/checkout-payment-attempt";
import { getAuthenticatedPaymentOutcome } from "@/lib/checkout/checkout-payment-outcome";
import { issueAuthenticatedCheckoutQuote } from "@/lib/checkout/checkout-quote";
import * as stripeProvider from "@/lib/checkout/stripe-provider";
import { getCustomerAuth } from "@/lib/customer/auth-server";
import { createPaymentsServiceClient } from "@/lib/payments-service/client";
import type { PaymentsMerchantKey } from "@/lib/payments-service/config";
import { signPaymentsEvent } from "@/lib/payments-service/event-signature";
import {
  createFakePaymentsService,
  makeTestAccessToken,
  TEST_PAYMENTS_API_CONFIG,
} from "@/lib/payments-service/test-support";
import { QUOTES_STOREFRONT_PUBLIC_ID } from "@/lib/seed/constants";
import { requireBranchContextMembership } from "@/lib/staff/branch-context";
import { isPaidOrder, listAuthoritativeOrders, paidObligationKey } from "@/lib/staff/orders";
import { defaultStorefrontDraftConfig } from "@/lib/storefront/default-theme";
import {
  assignPublishedCollection,
  createStorefront,
  publishStorefrontRelease,
  registerStorefrontDomain,
} from "@/lib/storefront/storefronts";
import { flowerTenantFixture, quotesTenantFixture } from "@/lib/tenant/fixtures";
import { createQuotesTwoLocationTenant } from "@/lib/tenant/fixtures-two-locations";
import { createTenantHierarchy, ensureSeedLocation } from "@/lib/tenant/repository";

const staffMocks = vi.hoisted(() => ({ requireStaffIdentity: vi.fn() }));

vi.mock("@/lib/staff/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/staff/auth")>();
  return { ...actual, requireStaffIdentity: staffMocks.requireStaffIdentity };
});

const paymentsMocks = vi.hoisted(() => ({
  fake: null as ReturnType<typeof createFakePaymentsService> | null,
}));

vi.mock("@/lib/payments-service/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/payments-service/client")>();
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    ...actual,
    createPaymentsServiceClient: (
      config: Parameters<typeof actual.createPaymentsServiceClient>[0],
      deps: Parameters<typeof actual.createPaymentsServiceClient>[1] = {},
    ) =>
      actual.createPaymentsServiceClient(
        config,
        deps.fetch
          ? deps
          : {
              getToken: async () =>
                `${encode({ alg: "none" })}.${encode({
                  roles: ["Payments.Create", "Payments.Read", "Payments.Refund"],
                })}.test-signature`,
              fetch: ((...args: Parameters<typeof fetch>) => paymentsMocks.fake!.fetch(...args)) as typeof fetch,
            },
      ),
  };
});

const integrationDescribe = hasIntegrationDatabase() ? describe : describe.skip;

const EVENT_KEY = randomBytes(32);
const EVENT_MERCHANT_IDS: Record<PaymentsMerchantKey, string> = {
  quotes: randomUUID(),
  azur: randomUUID(),
};
const PILOT_ENV: Record<string, string> = {
  PAYMENTS_SERVICE_MODE: "sandbox",
  PAYMENTS_SERVICE_BASE_URL: TEST_PAYMENTS_API_CONFIG.baseUrl,
  PAYMENTS_SERVICE_TOKEN_SCOPE: TEST_PAYMENTS_API_CONFIG.tokenScope,
  PAYMENTS_SERVICE_APPLICATION_ID: TEST_PAYMENTS_API_CONFIG.applicationId,
  PAYMENTS_SERVICE_EVENT_SIGNING_SECRET: `whsec_${EVENT_KEY.toString("base64")}`,
  PAYMENTS_QUOTES_MERCHANT_REFERENCE: "quotes-sandbox",
  PAYMENTS_QUOTES_EVENT_MERCHANT_ID: EVENT_MERCHANT_IDS.quotes,
  PAYMENTS_QUOTES_RETURN_URL: "https://quotes.dev.qosapp.com/checkout/success",
  PAYMENTS_QUOTES_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancel",
  PAYMENTS_AZUR_MERCHANT_REFERENCE: "azur-sandbox",
  PAYMENTS_AZUR_EVENT_MERCHANT_ID: EVENT_MERCHANT_IDS.azur,
  PAYMENTS_AZUR_RETURN_URL: "https://azur-storefront.test/checkout/success",
  PAYMENTS_AZUR_CANCEL_URL: "https://azur-storefront.test/checkout/cancel",
};
const PILOT_FLAGS = ["PAYMENTS_PILOT_QUOTES_ENABLED", "PAYMENTS_PILOT_AZUR_ENABLED"] as const;
const AZUR_STOREFRONT_PUBLIC_ID = "stf_azur_08f83237";
const isolationMatrix = [
  ["quotes", "payments_service"],
  ["quotes", "legacy_qos"],
  ["azur", "payments_service"],
  ["azur", "legacy_qos"],
] as const;

type SeededStore = {
  key: "quotes" | "azur";
  tenantId: string;
  storefrontPublicId: string;
  locationAPublicId: string;
  locationBPublicId: string;
  locationAId: string;
  locationBId: string;
  productPublicId: string;
  adminSubject: string;
  scopedSubject: string;
  hostname: string;
};

type Json = Record<string, unknown>;

function extractSessionCookie(setCookieHeader: string | null) {
  const match = setCookieHeader?.match(/better-auth\.session_token=([^;]+)/);
  return match ? `better-auth.session_token=${match[1]}` : "";
}

integrationDescribe("staff payment isolation and controlled recovery (QOS-257 / ZP-1144)", () => {
  let db: Awaited<ReturnType<typeof resetAndMigrate>>["db"];
  let sqlClient: Awaited<ReturnType<typeof resetAndMigrate>>["sql"];
  let quotes: SeededStore;
  let azur: SeededStore;
  let flowersAdmin: string;
  let customerCounter = 0;

  beforeAll(async () => {
    process.env.DATABASE_URL = integrationDatabaseUrl;
    process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-with-enough-length-for-validation";
    process.env.BETTER_AUTH_URL = "http://localhost:3000";
    delete process.env.STRIPE_SECRET_KEY;
    Object.assign(process.env, PILOT_ENV);

    const connection = await resetAndMigrate();
    db = connection.db;
    sqlClient = connection.sql;
    quotes = await seedQuotes();
    azur = await seedAzur();
    flowersAdmin = (await seedFlowers()).adminSubject;
  }, 180_000);

  afterAll(async () => {
    for (const name of [...Object.keys(PILOT_ENV), ...PILOT_FLAGS, "BETTER_AUTH_SECRET", "BETTER_AUTH_URL"]) {
      delete process.env[name];
    }
    await sqlClient.end({ timeout: 5 });
  });

  beforeEach(() => {
    staffMocks.requireStaffIdentity.mockReset();
  });

  afterEach(() => {
    for (const flag of PILOT_FLAGS) delete process.env[flag];
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.env.PAYMENTS_SERVICE_EVENT_SIGNING_SECRET = PILOT_ENV.PAYMENTS_SERVICE_EVENT_SIGNING_SECRET;
  });

  async function seedMember(
    tenantId: string,
    subject: string,
    role: "administrator" | "user",
    locationIds: string[] = [],
  ) {
    const [identity] = await db
      .insert(staffIdentities)
      .values({ providerSubject: subject, email: subject })
      .returning();
    const [membership] = await db
      .insert(staffMemberships)
      .values({ tenantId, staffIdentityId: identity.id, role })
      .returning();
    for (const locationId of locationIds) {
      await db.insert(staffLocationScopes).values({ tenantId, staffMembershipId: membership.id, locationId });
    }
    return { membershipId: membership.id, role, staffIdentityId: identity.id };
  }

  async function seedMenuProduct(
    tenantId: string,
    admin: Awaited<ReturnType<typeof seedMember>>,
    adminSubject: string,
    locationIds: string[],
    name: string,
  ) {
    const product = await createDraftProduct(db, tenantId, admin, {
      internalName: `${name}-flat-white`,
      translations: {
        en: { displayName: "Flat white", description: "Coffee" },
        ar: { displayName: "فلات وايت", description: "قهوة" },
      },
      defaultVariant: { amountMinor: 1800, currency: "AED" },
    });
    const menu = await createDraftMenu(db, tenantId, admin, {
      internalName: `${name}-menu`,
      locationIds,
      translations: { en: { displayName: "Menu" }, ar: { displayName: "قائمة" } },
      sections: [
        {
          internalName: "coffee",
          sortOrder: 0,
          translations: { en: { displayName: "Coffee" }, ar: { displayName: "قهوة" } },
          products: [{ productPublicId: product.publicId, sortOrder: 0 }],
        },
      ],
    });
    for (const locale of ["en", "ar"] as const) {
      await approveProductTranslation(db, tenantId, adminSubject, product.publicId, locale, {
        expectedTranslationVersion: product.translations[locale].translationVersion,
      });
    }
    await publishDraftMenuToLocations(db, tenantId, adminSubject, menu.publicId, { locationIds });
    return { product, menu };
  }

  async function seedQuotes(): Promise<SeededStore> {
    const hierarchy = await createQuotesTwoLocationTenant(db);
    const adminSubject = "admin.qos257.quotes@test";
    const scopedSubject = "user.qos257.hbz@test";
    const admin = await seedMember(hierarchy.tenant.id, adminSubject, "administrator");
    await seedMember(hierarchy.tenant.id, scopedSubject, "user", [hierarchy.locationA.id]);
    const { product, menu } = await seedMenuProduct(
      hierarchy.tenant.id,
      admin,
      adminSubject,
      [hierarchy.locationA.id, hierarchy.locationB.id],
      "qos257-quotes",
    );
    const created = await createStorefront(db, hierarchy.tenant.id, {
      brandPublicId: hierarchy.brand.publicId,
      internalName: "Quotes qos257 storefront",
      slug: "quotes-qos257",
      defaultLocale: "en",
      supportedLocales: ["en", "ar"],
      draftConfig: defaultStorefrontDraftConfig("hospitality"),
      locationPublicIds: [hierarchy.locationA.publicId, hierarchy.locationB.publicId],
    });
    await db.update(storefronts).set({ publicId: QUOTES_STOREFRONT_PUBLIC_ID }).where(eq(storefronts.publicId, created.publicId));
    await registerStorefrontDomain(db, hierarchy.tenant.id, QUOTES_STOREFRONT_PUBLIC_ID, {
      hostname: "quotes-qos257.dev.qosapp.com",
      domainType: "platform_subdomain",
      lifecycleStatus: "active",
      isPrimary: true,
    });
    for (const location of [hierarchy.locationA, hierarchy.locationB]) {
      await assignPublishedCollection(
        db,
        hierarchy.tenant.id,
        QUOTES_STOREFRONT_PUBLIC_ID,
        location.publicId,
        menu.publicId,
      );
    }
    await publishStorefrontRelease(db, hierarchy.tenant.id, QUOTES_STOREFRONT_PUBLIC_ID, adminSubject);
    return {
      key: "quotes",
      tenantId: hierarchy.tenant.id,
      storefrontPublicId: QUOTES_STOREFRONT_PUBLIC_ID,
      locationAPublicId: hierarchy.locationA.publicId,
      locationBPublicId: hierarchy.locationB.publicId,
      locationAId: hierarchy.locationA.id,
      locationBId: hierarchy.locationB.id,
      productPublicId: product.publicId,
      adminSubject,
      scopedSubject,
      hostname: "quotes-qos257.dev.qosapp.com",
    };
  }

  async function seedAzur(): Promise<SeededStore> {
    const fixture = {
      ...quotesTenantFixture(),
      tenant: { ...quotesTenantFixture().tenant, publicId: "ten_azur-caf_4a4b1b59", name: "Azur Café" },
      organization: { publicId: "org_azur_default", name: "Azur Organization" },
      brand: { publicId: "brd_azur", name: "Azur" },
      location: {
        publicId: "loc_al-warqaa_a8e66638",
        name: "Al Warqaa",
        slug: "al-warqaa",
        timezone: "Asia/Dubai",
      },
    };
    const hierarchy = await createTenantHierarchy(db, fixture);
    const locationB = await ensureSeedLocation(db, {
      tenantId: hierarchy.tenant.id,
      brandId: hierarchy.brand.id,
      publicId: "loc_azur_marina",
      name: "Marina",
      slug: "azur-marina",
      timezone: "Asia/Dubai",
    });
    const adminSubject = "admin.qos257.azur@test";
    const scopedSubject = "user.qos257.warqaa@test";
    const admin = await seedMember(hierarchy.tenant.id, adminSubject, "administrator");
    await seedMember(hierarchy.tenant.id, scopedSubject, "user", [hierarchy.location.id]);
    const { product, menu } = await seedMenuProduct(
      hierarchy.tenant.id,
      admin,
      adminSubject,
      [hierarchy.location.id, locationB.id],
      "qos257-azur",
    );
    const created = await createStorefront(db, hierarchy.tenant.id, {
      brandPublicId: hierarchy.brand.publicId,
      internalName: "Azur qos257 storefront",
      slug: "azur-qos257",
      defaultLocale: "en",
      supportedLocales: ["en", "ar"],
      draftConfig: defaultStorefrontDraftConfig("hospitality"),
      locationPublicIds: [hierarchy.location.publicId, locationB.publicId],
    });
    await db.update(storefronts).set({ publicId: AZUR_STOREFRONT_PUBLIC_ID }).where(eq(storefronts.publicId, created.publicId));
    await registerStorefrontDomain(db, hierarchy.tenant.id, AZUR_STOREFRONT_PUBLIC_ID, {
      hostname: "azur-qos257.dev.qosapp.com",
      domainType: "platform_subdomain",
      lifecycleStatus: "active",
      isPrimary: true,
    });
    for (const location of [hierarchy.location, locationB]) {
      await assignPublishedCollection(
        db,
        hierarchy.tenant.id,
        AZUR_STOREFRONT_PUBLIC_ID,
        location.publicId,
        menu.publicId,
      );
    }
    await publishStorefrontRelease(db, hierarchy.tenant.id, AZUR_STOREFRONT_PUBLIC_ID, adminSubject);
    return {
      key: "azur",
      tenantId: hierarchy.tenant.id,
      storefrontPublicId: AZUR_STOREFRONT_PUBLIC_ID,
      locationAPublicId: hierarchy.location.publicId,
      locationBPublicId: locationB.publicId,
      locationAId: hierarchy.location.id,
      locationBId: locationB.id,
      productPublicId: product.publicId,
      adminSubject,
      scopedSubject,
      hostname: "azur-qos257.dev.qosapp.com",
    };
  }

  async function seedFlowers() {
    const hierarchy = await createTenantHierarchy(db, flowerTenantFixture());
    const adminSubject = "admin.qos257.flowers@test";
    await seedMember(hierarchy.tenant.id, adminSubject, "administrator", [hierarchy.location.id]);
    return { tenantId: hierarchy.tenant.id, adminSubject };
  }

  async function startCheckout(store: SeededStore, locationPublicId = store.locationAPublicId) {
    customerCounter += 1;
    const email = `qos257-${store.key}-${customerCounter}@example.com`;
    const auth = getCustomerAuth();
    await auth.api.signUpEmail({ body: { email, password: "Password123!", name: `QOS-257 customer ${customerCounter}` } });
    await db.update(customerAuthUsers).set({ emailVerified: true }).where(eq(customerAuthUsers.email, email));
    const signIn = await auth.api.signInEmail({
      body: { email, password: "Password123!", rememberMe: true },
      asResponse: true,
    });
    const request = new Request("http://localhost/api/public/checkout/payment-attempts", {
      headers: { Cookie: extractSessionCookie(signIn.headers.get("set-cookie")) },
    });
    const context = { storefrontPublicId: store.storefrontPublicId, locationPublicId };
    const empty = await getCustomerAccountBasket(db, request, context);
    const basket = await upsertCustomerAccountBasketLine(db, request, {
      ...context,
      productPublicId: store.productPublicId,
      quantity: 2,
      expectedVersion: empty.version,
    });
    const quote = await issueAuthenticatedCheckoutQuote(db, request, context, {
      expectedBasketVersion: basket.version,
      operationId: `quote_qos257_${customerCounter}`,
    });
    return { store, request, context, quote, email };
  }

  function newFake() {
    const fake = createFakePaymentsService();
    paymentsMocks.fake = fake;
    return fake;
  }

  function paymentsClient(fake: ReturnType<typeof createFakePaymentsService>) {
    return createPaymentsServiceClient(TEST_PAYMENTS_API_CONFIG, {
      getToken: async () => makeTestAccessToken(["Payments.Create", "Payments.Read", "Payments.Refund"]),
      fetch: fake.fetch,
    });
  }

  function setOwner(store: SeededStore, owner: "legacy_qos" | "payments_service") {
    process.env[store.key === "quotes" ? "PAYMENTS_PILOT_QUOTES_ENABLED" : "PAYMENTS_PILOT_AZUR_ENABLED"] =
      owner === "payments_service" ? "true" : "false";
  }

  async function pay(
    checkout: Awaited<ReturnType<typeof startCheckout>>,
    owner: "legacy_qos" | "payments_service",
    fake: ReturnType<typeof createFakePaymentsService>,
  ) {
    setOwner(checkout.store, owner);
    return createAuthenticatedPaymentAttempt(
      db,
      checkout.request,
      checkout.context,
      {
        operationId: `pay_${randomUUID()}`,
        quotePublicId: checkout.quote.quotePublicId,
        expectedQuoteVersion: checkout.quote.version,
        returnPath: "/checkout/return",
        cancelPath: "/checkout/cancel",
      },
      owner === "payments_service" ? { paymentsClient: paymentsClient(fake) } : {},
    );
  }

  async function loadAttempt(publicId: string) {
    const [row] = await db
      .select()
      .from(storefrontCheckoutPaymentAttempts)
      .where(eq(storefrontCheckoutPaymentAttempts.publicId, publicId))
      .limit(1);
    return row;
  }

  async function deliverEvent(
    merchant: PaymentsMerchantKey,
    fields: { paymentId: string; status: string; eventId?: string; occurredAt?: string },
    options: { key?: Buffer; timestamp?: number } = {},
  ) {
    const eventId = fields.eventId ?? randomUUID();
    const body = JSON.stringify({
      event_id: eventId,
      event_type: "payment.status_changed",
      event_version: "1",
      application_id: TEST_PAYMENTS_API_CONFIG.applicationId,
      merchant_id: EVENT_MERCHANT_IDS[merchant],
      payment_id: fields.paymentId,
      status: fields.status,
      occurred_at: fields.occurredAt ?? new Date().toISOString(),
    });
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const response = await paymentsWebhookPOST(
      new Request("http://localhost/api/webhooks/payments", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": eventId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signPaymentsEvent(options.key ?? EVENT_KEY, eventId, timestamp, Buffer.from(body)),
        },
        body,
      }),
    );
    return { status: response.status, body: (await response.json()) as Json, eventId, rawBody: body, timestamp };
  }

  async function succeedService(store: SeededStore, fake: ReturnType<typeof createFakePaymentsService>, paymentId: string) {
    fake.setStatus(paymentId, "succeeded");
    return deliverEvent(store.key, { paymentId, status: "succeeded" });
  }

  function sandboxSession(id: string) {
    return {
      providerMode: "sandbox" as const,
      providerReference: id,
      handoff: {
        kind: "hosted_checkout_url" as const,
        sessionId: id,
        isLabelledFixture: false,
        url: `https://checkout.stripe.com/c/pay/${id}`,
      },
    };
  }

  async function stripeEvent(
    type: "checkout.session.completed" | "checkout.session.expired",
    input: stripeProvider.StripeCheckoutSessionInput,
    sessionId: string,
    eventId?: string,
    secret = process.env.STRIPE_WEBHOOK_SECRET,
  ) {
    const payload = JSON.stringify({
      id: eventId ?? `evt_${randomUUID()}`,
      type,
      livemode: false,
      data: {
        object: {
          id: sessionId,
          status: type === "checkout.session.expired" ? "expired" : "complete",
          payment_status: type === "checkout.session.expired" ? "unpaid" : "paid",
          livemode: false,
          amount_total: input.quote.totalMinor,
          currency: input.quote.currency.toLowerCase(),
          metadata: { tenant_id: input.tenantId, payment_attempt_public_id: input.paymentAttemptPublicId },
        },
      },
    });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: secret! });
    const response = await stripeWebhookPOST(
      new Request("http://localhost/api/webhooks/stripe/checkout", {
        method: "POST",
        body: payload,
        headers: { "stripe-signature": signature },
      }),
    );
    return { status: response.status, body: (await response.json()) as Json, payload, signature };
  }

  async function startStripeCheckout(store: SeededStore, locationPublicId = store.locationAPublicId) {
    const fake = newFake();
    const checkout = await startCheckout(store, locationPublicId);
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", randomBytes(32).toString("hex"));
    vi.stubEnv("STRIPE_SECRET_KEY", `sk_test_${randomUUID()}`);
    const sessionId = `cs_test_${randomUUID()}`;
    const stripe = vi.spyOn(stripeProvider, "createStripeCheckoutSession").mockResolvedValue(sandboxSession(sessionId));
    const created = await pay(checkout, "legacy_qos", fake);
    const input = stripe.mock.calls.at(-1)?.[0];
    if (!input) throw new Error("Stripe checkout session was not created.");
    return { checkout, created, sessionId, input, fake };
  }

  async function settle(
    store: SeededStore,
    owner: "legacy_qos" | "payments_service",
    created: { paymentAttemptPublicId: string },
    fake: ReturnType<typeof createFakePaymentsService>,
    stripe?: { input: stripeProvider.StripeCheckoutSessionInput; sessionId: string },
  ) {
    if (owner === "payments_service") {
      const row = await loadAttempt(created.paymentAttemptPublicId);
      return succeedService(store, fake, row.paymentsPaymentId!);
    }
    const completed = await stripeEvent("checkout.session.completed", stripe!.input, stripe!.sessionId);
    expect(completed.status).toBe(200);
    return completed;
  }

  async function ledger() {
    const [row] = await sqlClient<{
      attempts: number;
      refunds: number;
      events: number;
      succeeded: number;
    }[]>`
      select
        (select count(*)::int from qos.storefront_checkout_payment_attempts) as attempts,
        (select count(*)::int from qos.storefront_checkout_payment_refunds) as refunds,
        (select count(*)::int from qos.storefront_checkout_provider_events) as events,
        (select count(*)::int from qos.storefront_checkout_payment_attempts where status = 'succeeded') as succeeded`;
    return row;
  }

  async function attemptStamp(publicId: string) {
    const row = await loadAttempt(publicId);
    return {
      status: row.status,
      updatedAt: row.updatedAt.toISOString(),
      reconciledAt: row.reconciledAt?.toISOString() ?? null,
      needsReconciliation: row.needsReconciliation,
      lastProviderEventId: row.lastProviderEventId,
    };
  }

  async function denialSnapshot(publicId: string, fake: ReturnType<typeof createFakePaymentsService>) {
    return {
      ledger: await ledger(),
      stamp: await attemptStamp(publicId),
      paymentsRequests: fake.requests.length,
      paymentsRefunds: fake.requests.filter((request) => request.path.endsWith("/refunds")).length,
      paymentsIntents: fake.intents.size,
      fakeRefunds: fake.refunds.size,
    };
  }

  function asJson(response: Response) {
    return response.json() as Promise<Json>;
  }

  function staffRequest(tenantId: string, attempt: string, method: "GET" | "POST", body?: Json) {
    return new Request(
      `http://localhost/api/tenants/${tenantId}/checkout/payment-attempts/${attempt}${method === "POST" ? "/refunds" : ""}`,
      {
        method,
        headers: { "content-type": "application/json" },
        body: method === "POST" ? JSON.stringify(body ?? { operationId: `refund_${randomUUID().slice(0, 12)}` }) : undefined,
      },
    );
  }

  function params(tenantId: string, paymentAttemptPublicId: string) {
    return { params: Promise.resolve({ tenantId, paymentAttemptPublicId }) };
  }

  async function staffGet(tenantId: string, subject: string, attempt: string) {
    staffMocks.requireStaffIdentity.mockResolvedValue({ subject, email: subject });
    const response = await staffAttemptGET(staffRequest(tenantId, attempt, "GET"), params(tenantId, attempt));
    return { status: response.status, headers: response.headers, body: await asJson(response) };
  }

  async function staffRefund(tenantId: string, subject: string, attempt: string, body?: Json) {
    staffMocks.requireStaffIdentity.mockResolvedValue({ subject, email: subject });
    const response = await staffRefundPOST(staffRequest(tenantId, attempt, "POST", body), params(tenantId, attempt));
    return { status: response.status, headers: response.headers, body: await asJson(response) };
  }

  function expectPrivate(headers: Headers) {
    expect(headers.get("cache-control")).toBe("private, no-store");
  }

  function expectStaffPrivate(headers: Headers) {
    expectPrivate(headers);
    expect(headers.get("vary")).toBe("Cookie");
  }

  /**
   * Every Stripe SDK call, whatever the resource, goes through the shared
   * request sender. Spying on its prototype counts outbound Stripe calls and
   * guarantees none of them reaches the network.
   */
  function spyStripeTransport() {
    const client = new Stripe("sk_test_qos257_transport_spy") as unknown as { _requestSender: object };
    const sender = Object.getPrototypeOf(client._requestSender) as { _request: (...args: unknown[]) => void };
    return vi.spyOn(sender, "_request").mockImplementation(() => {
      throw new Error("QOS-257: unexpected outbound Stripe call.");
    });
  }

  /** The staff-visible guarantee: one paid order for the basket version and no duplicate_payment flag. */
  async function expectSinglePaidOrder(store: SeededStore, paymentAttemptPublicId: string) {
    const membership = await requireBranchContextMembership(db, store.tenantId, store.adminSubject);
    const page = await listAuthoritativeOrders(db, store.tenantId, membership, "all", { limit: 200 });
    expect(page.nextCursor).toBeNull();
    const order = page.orders.find((candidate) => candidate.paymentAttemptPublicId === paymentAttemptPublicId);
    expect(order).toBeDefined();
    const obligation = page.orders.filter((candidate) => paidObligationKey(candidate) === paidObligationKey(order!));
    expect(obligation.filter(isPaidOrder).map((candidate) => candidate.paymentAttemptPublicId)).toEqual([
      paymentAttemptPublicId,
    ]);
    expect(obligation.filter((candidate) => candidate.exception === "duplicate_payment")).toEqual([]);
    expect(order!.exception).toBeNull();
  }

  async function providerEventRow(providerEventId: string) {
    const [row] = await sqlClient<{ processing_status: string; payment_attempt_id: string | null }[]>`
      select processing_status, payment_attempt_id
      from qos.storefront_checkout_provider_events
      where provider_event_id = ${providerEventId}`;
    return row;
  }

  function expectDenied(
    result: { status: number; headers: Headers; body: Json },
    expectedStatus: number,
    secrets: string[],
  ) {
    expect(result.status).toBe(expectedStatus);
    expectPrivate(result.headers);
    for (const key of ["orders", "attempt", "refund", "paymentAttempt", "outcome", "checkout", "receipt"]) {
      expect(result.body).not.toHaveProperty(key);
    }
    const rendered = JSON.stringify(result.body);
    expect(rendered).not.toMatch(/@example\.com/i);
    for (const secret of secrets) {
      expect(rendered).not.toContain(secret);
    }
  }

  function secretsOf(
    created: { paymentAttemptPublicId: string },
    checkout: Awaited<ReturnType<typeof startCheckout>>,
    row: Awaited<ReturnType<typeof loadAttempt>>,
  ) {
    return [
      created.paymentAttemptPublicId,
      checkout.quote.quotePublicId,
      checkout.quote.basketPublicId,
      checkout.email,
      row.providerReference,
      row.paymentsPaymentId,
    ].filter((value): value is string => Boolean(value));
  }

  async function paidAttempt(
    store: SeededStore,
    owner: "legacy_qos" | "payments_service",
    locationPublicId = store.locationAPublicId,
  ) {
    if (owner === "legacy_qos") {
      const started = await startStripeCheckout(store, locationPublicId);
      await settle(store, owner, started.created, started.fake, started);
      return {
        checkout: started.checkout,
        created: started.created,
        fake: started.fake,
        row: await loadAttempt(started.created.paymentAttemptPublicId),
        stripe: { input: started.input, sessionId: started.sessionId },
      };
    }
    const fake = newFake();
    const checkout = await startCheckout(store, locationPublicId);
    const created = await pay(checkout, owner, fake);
    await settle(store, owner, created, fake);
    return { checkout, created, fake, row: await loadAttempt(created.paymentAttemptPublicId) };
  }

  describe("wrong-merchant reads and refunds", () => {
    it.each(isolationMatrix)(
      "%s %s: foreign-tenant staff cannot read or refund another merchant's payment attempt",
      async (storeKey, owner) => {
        const store = storeKey === "quotes" ? quotes : azur;
        const other = storeKey === "quotes" ? azur : quotes;
        const paid = await paidAttempt(store, owner);
        const secrets = secretsOf(paid.created, paid.checkout, paid.row);
        const before = await denialSnapshot(paid.created.paymentAttemptPublicId, paid.fake);
        const stripeTransport = spyStripeTransport();

        for (const actor of [other.adminSubject, other.scopedSubject, flowersAdmin]) {
          const readOwnTenant = await staffGet(other.tenantId, actor, paid.created.paymentAttemptPublicId);
          expectDenied(readOwnTenant, 404, secrets);

          // A non-admin is refused on role before any attempt lookup, so a
          // foreign attempt ID looks exactly like any other ID to them.
          const ownTenantRefundStatus = actor === other.scopedSubject ? 403 : 404;
          const refundOwnTenant = await staffRefund(other.tenantId, actor, paid.created.paymentAttemptPublicId);
          expectDenied(refundOwnTenant, ownTenantRefundStatus, secrets);
          if (actor === other.scopedSubject) {
            expect(refundOwnTenant.body).toEqual({ error: "Administrator membership is required for this action." });
          }
          expectDenied(
            await staffRefund(other.tenantId, actor, paid.created.paymentAttemptPublicId, {
              operationId: `partial_${randomUUID().slice(0, 8)}`,
              amountMinor: 100,
            }),
            ownTenantRefundStatus,
            secrets,
          );

          const readForeignTenant = await staffGet(store.tenantId, actor, paid.created.paymentAttemptPublicId);
          expectDenied(readForeignTenant, 404, secrets);
          expect(readForeignTenant.body.error).toBe("Business not found.");

          const refundForeignTenant = await staffRefund(store.tenantId, actor, paid.created.paymentAttemptPublicId);
          expectDenied(refundForeignTenant, 404, secrets);
          expect(refundForeignTenant.body.error).toBe("Business not found.");
        }

        expect(await denialSnapshot(paid.created.paymentAttemptPublicId, paid.fake)).toEqual(before);
        expect(stripeTransport).not.toHaveBeenCalled();

        const own = await staffGet(store.tenantId, store.adminSubject, paid.created.paymentAttemptPublicId);
        expect(own.status).toBe(200);
        expectStaffPrivate(own.headers);
        expect(own.body).toMatchObject({
          paymentAttempt: { paymentAttemptPublicId: paid.created.paymentAttemptPublicId, status: "succeeded" },
        });
      },
    );

    it.each(["payments_service", "legacy_qos"] as const)(
      "quotes %s: branch-scoped staff cannot read an unauthorized branch, and every non-admin refund gets the same administrator denial",
      async (owner) => {
        const store = quotes;
        const home = await paidAttempt(store, owner, store.locationAPublicId);
        const away = await paidAttempt(store, owner, store.locationBPublicId);
        const secrets = [
          ...secretsOf(away.created, away.checkout, away.row),
          ...secretsOf(home.created, home.checkout, home.row),
        ];
        const beforeAway = await denialSnapshot(away.created.paymentAttemptPublicId, away.fake);
        const beforeHome = await denialSnapshot(home.created.paymentAttemptPublicId, home.fake);
        const stripeTransport = spyStripeTransport();

        const deniedRead = await staffGet(store.tenantId, store.scopedSubject, away.created.paymentAttemptPublicId);
        expectDenied(deniedRead, 403, secrets);
        expect(deniedRead.body.error).toBe("Staff membership does not include the requested branch.");

        // Missing, other-branch and own-branch attempt IDs must be
        // indistinguishable to a non-admin: no existence or branch oracle.
        const missingAttempt = `pay_qos257_missing_${randomUUID().slice(0, 8)}`;
        const refundDenials = new Set<string>();
        for (const attempt of [missingAttempt, away.created.paymentAttemptPublicId, home.created.paymentAttemptPublicId]) {
          for (const body of [undefined, { operationId: `partial_${randomUUID().slice(0, 8)}`, amountMinor: 500 }]) {
            const denied = await staffRefund(store.tenantId, store.scopedSubject, attempt, body);
            expectDenied(denied, 403, secrets);
            expect(denied.headers.get("vary")).toBe("Cookie");
            expect(denied.body).toEqual({ error: "Administrator membership is required for this action." });
            refundDenials.add(`${denied.status}:${JSON.stringify(denied.body)}`);
          }
        }
        expect(refundDenials.size).toBe(1);

        expect(await denialSnapshot(away.created.paymentAttemptPublicId, away.fake)).toEqual(beforeAway);
        expect(await denialSnapshot(home.created.paymentAttemptPublicId, home.fake)).toEqual(beforeHome);
        expect(stripeTransport).not.toHaveBeenCalled();

        const homeRead = await staffGet(store.tenantId, store.scopedSubject, home.created.paymentAttemptPublicId);
        expect(homeRead.status).toBe(200);
        expectStaffPrivate(homeRead.headers);
        expect(homeRead.body).toMatchObject({
          paymentAttempt: { paymentAttemptPublicId: home.created.paymentAttemptPublicId, status: "succeeded" },
        });
      },
    );

    it.each(isolationMatrix)(
      "%s %s: a customer cannot read staff receipts or trigger staff refunds, including another customer's attempt",
      async (storeKey, owner) => {
        const store = storeKey === "quotes" ? quotes : azur;
        const paid = await paidAttempt(store, owner);
        const stranger = await startCheckout(store);
        const secrets = secretsOf(paid.created, paid.checkout, paid.row);
        const before = await denialSnapshot(paid.created.paymentAttemptPublicId, paid.fake);
        const stripeTransport = spyStripeTransport();

        const actual = await vi.importActual<typeof import("@/lib/staff/auth")>("@/lib/staff/auth");
        staffMocks.requireStaffIdentity.mockImplementation(actual.requireStaffIdentity);
        vi.stubEnv("STAFF_BETTER_AUTH_SECRET", "qos257-staff-route-secret-qos257-staff");
        const unauthenticated = await staffAttemptGET(
          staffRequest(store.tenantId, paid.created.paymentAttemptPublicId, "GET"),
          params(store.tenantId, paid.created.paymentAttemptPublicId),
        );
        expectDenied(
          { status: unauthenticated.status, headers: unauthenticated.headers, body: await asJson(unauthenticated) },
          401,
          secrets,
        );

        const customerRefund = await staffRefundPOST(
          new Request(
            `http://localhost/api/tenants/${store.tenantId}/checkout/payment-attempts/${paid.created.paymentAttemptPublicId}/refunds`,
            {
              method: "POST",
              headers: { "content-type": "application/json", cookie: stranger.request.headers.get("cookie") ?? "" },
              body: JSON.stringify({ operationId: `refund_${randomUUID().slice(0, 12)}` }),
            },
          ),
          params(store.tenantId, paid.created.paymentAttemptPublicId),
        );
        expectDenied(
          { status: customerRefund.status, headers: customerRefund.headers, body: await asJson(customerRefund) },
          401,
          secrets,
        );

        const publicUrl = (path: string) => {
          const url = new URL(`http://localhost${path}`);
          url.searchParams.set("contractVersion", "2");
          url.searchParams.set("storefrontPublicId", store.storefrontPublicId);
          url.searchParams.set("locationPublicId", store.locationAPublicId);
          return url;
        };
        const stolenAttempt = await publicAttemptGET(
          new Request(publicUrl(`/api/public/checkout/payment-attempts/${paid.created.paymentAttemptPublicId}`), {
            headers: { cookie: stranger.request.headers.get("cookie") ?? "" },
          }),
          { params: Promise.resolve({ paymentAttemptPublicId: paid.created.paymentAttemptPublicId }) },
        );
        expectDenied(
          { status: stolenAttempt.status, headers: stolenAttempt.headers, body: await asJson(stolenAttempt) },
          404,
          secrets,
        );
        const stolenLatest = await latestReturnGET(
          new Request(publicUrl("/api/public/checkout/payment-returns/latest"), {
            headers: { cookie: stranger.request.headers.get("cookie") ?? "" },
          }),
        );
        const latestBody = await asJson(stolenLatest);
        expect([200, 404]).toContain(stolenLatest.status);
        expectPrivate(stolenLatest.headers);
        expect(JSON.stringify(latestBody)).not.toContain(paid.created.paymentAttemptPublicId);
        expect(latestBody).not.toHaveProperty("refund");
        expect(latestBody).not.toHaveProperty("paymentAttempt");

        expect(await denialSnapshot(paid.created.paymentAttemptPublicId, paid.fake)).toEqual(before);
        expect(stripeTransport).not.toHaveBeenCalled();
      },
    );
  });

  describe("controlled failure and recovery", () => {
    it.each(isolationMatrix)(
      "%s %s: invalid or tampered webhook and inbox signatures are rejected with zero state change",
      async (storeKey, owner) => {
        const store = storeKey === "quotes" ? quotes : azur;
        if (owner === "payments_service") {
          const fake = newFake();
          const checkout = await startCheckout(store);
          const created = await pay(checkout, owner, fake);
          const row = await loadAttempt(created.paymentAttemptPublicId);
          const before = await denialSnapshot(created.paymentAttemptPublicId, fake);
          const paymentId = row.paymentsPaymentId!;
          fake.setStatus(paymentId, "succeeded");
          const wrongKey = await deliverEvent(store.key, { paymentId, status: "succeeded" }, { key: randomBytes(32) });
          expect(wrongKey.status).toBe(401);
          expect(wrongKey.body).toMatchObject({ error: expect.any(String) });

          const eventId = randomUUID();
          const occurredAt = new Date().toISOString();
          const rawBody = JSON.stringify({
            event_id: eventId,
            event_type: "payment.status_changed",
            event_version: "1",
            application_id: TEST_PAYMENTS_API_CONFIG.applicationId,
            merchant_id: EVENT_MERCHANT_IDS[store.key],
            payment_id: paymentId,
            status: "succeeded",
            occurred_at: occurredAt,
          });
          const timestamp = Math.floor(Date.now() / 1000);
          const signature = signPaymentsEvent(EVENT_KEY, eventId, timestamp, Buffer.from(rawBody));
          const post = async (headers: Record<string, string>, body = rawBody) => {
            const response = await paymentsWebhookPOST(
              new Request("http://localhost/api/webhooks/payments", {
                method: "POST",
                headers: { "content-type": "application/json", ...headers },
                body,
              }),
            );
            return { status: response.status, body: (await response.json()) as Json };
          };
          const tampered = await post(
            { "webhook-id": eventId, "webhook-timestamp": String(timestamp), "webhook-signature": signature },
            rawBody.replace("succeeded", "refunded"),
          );
          expect(tampered).toEqual({ status: 401, body: { error: "Invalid Payments event signature." } });

          const unsigned = await post({ "webhook-id": eventId, "webhook-timestamp": String(timestamp) });
          expect(unsigned).toEqual({ status: 401, body: { error: "Missing or invalid webhook-signature header." } });

          // Correctly signed with the live key, but outside the replay window.
          const stale = await deliverEvent(
            store.key,
            { paymentId, status: "succeeded" },
            { timestamp: timestamp - 3_600 },
          );
          expect(stale).toMatchObject({
            status: 401,
            body: { error: "webhook-timestamp is outside the accepted window." },
          });
          expect(await denialSnapshot(created.paymentAttemptPublicId, fake)).toEqual(before);
        } else {
          const started = await startStripeCheckout(store);
          const beforeStripe = await denialSnapshot(started.created.paymentAttemptPublicId, started.fake);
          const payload = JSON.stringify({
            id: `evt_${randomUUID()}`,
            type: "checkout.session.completed",
            livemode: false,
            data: {
              object: {
                id: started.sessionId,
                status: "complete",
                payment_status: "paid",
                livemode: false,
                amount_total: started.input.quote.totalMinor,
                currency: "aed",
                metadata: {
                  tenant_id: started.input.tenantId,
                  payment_attempt_public_id: started.created.paymentAttemptPublicId,
                },
              },
            },
          });
          const post = async (headers: Record<string, string>) => {
            const response = await stripeWebhookPOST(
              new Request("http://localhost/api/webhooks/stripe/checkout", { method: "POST", body: payload, headers }),
            );
            return { status: response.status, body: (await response.json()) as Json };
          };
          const bad = await post({
            "stripe-signature": Stripe.webhooks.generateTestHeaderString({
              payload,
              secret: "whsec_tampered_not_the_configured_secret",
            }),
          });
          expect(bad).toEqual({ status: 400, body: { error: "Invalid Stripe webhook signature." } });

          const unsigned = await post({});
          expect(unsigned).toEqual({ status: 400, body: { error: "Missing Stripe-Signature header." } });

          // Correctly signed with the configured secret, but outside Stripe's replay tolerance.
          const stale = await post({
            "stripe-signature": Stripe.webhooks.generateTestHeaderString({
              payload,
              secret: process.env.STRIPE_WEBHOOK_SECRET!,
              timestamp: Math.floor(Date.now() / 1000) - 3_600,
            }),
          });
          expect(stale).toEqual({ status: 400, body: { error: "Invalid Stripe webhook signature." } });
          expect(await denialSnapshot(started.created.paymentAttemptPublicId, started.fake)).toEqual(beforeStripe);
        }
      },
    );

    it.each(isolationMatrix)(
      "%s %s: early, out-of-order and reordered events still yield one paid order",
      async (storeKey, owner) => {
        const store = storeKey === "quotes" ? quotes : azur;
        if (owner === "payments_service") {
          // Early: Payments signs and sends an event while QOS is still waiting
          // for the create response, so the payment ID is not linked yet.
          const earlyEventId = randomUUID();
          const earlyAt = new Date().toISOString();
          let early: Awaited<ReturnType<typeof deliverEvent>> | undefined;
          let earlyRow: Awaited<ReturnType<typeof providerEventRow>> | undefined;
          const fake = createFakePaymentsService({
            onCreate: async (intent) => {
              early = await deliverEvent(store.key, {
                paymentId: intent.id,
                status: "succeeded",
                eventId: earlyEventId,
                occurredAt: earlyAt,
              });
              earlyRow = await providerEventRow(earlyEventId);
              // Linking triggers a verified read; let it fail so the saved
              // event stays unapplied until Payments redelivers it.
              fake.setReadBehaviour("server_error");
            },
          });
          paymentsMocks.fake = fake;
          const checkout = await startCheckout(store);
          const created = await pay(checkout, owner, fake);
          const row = await loadAttempt(created.paymentAttemptPublicId);
          const paymentId = row.paymentsPaymentId!;
          expect(early).toMatchObject({
            status: 503,
            body: { error: "Payments event is saved; its payment is not linked to a QOS attempt yet." },
          });
          expect(earlyRow).toEqual({ processing_status: "received", payment_attempt_id: null });
          expect(await providerEventRow(earlyEventId)).toEqual({ processing_status: "received", payment_attempt_id: row.id });
          expect((await loadAttempt(created.paymentAttemptPublicId)).status).not.toBe("succeeded");
          fake.setReadBehaviour("ok");

          // Redelivery after the link settles the payment exactly once.
          fake.setStatus(paymentId, "succeeded");
          const redelivered = await deliverEvent(store.key, {
            paymentId,
            status: "succeeded",
            eventId: earlyEventId,
            occurredAt: earlyAt,
          });
          expect(redelivered).toMatchObject({ status: 200, body: { outcome: "applied" } });
          expect(await providerEventRow(earlyEventId)).toMatchObject({ payment_attempt_id: row.id });
          const settledStamp = await attemptStamp(created.paymentAttemptPublicId);
          expect(settledStamp).toMatchObject({ status: "succeeded", needsReconciliation: false });
          expect(settledStamp.reconciledAt).not.toBeNull();

          // Out of order: Payments now reports a lower status. The consumer
          // re-reads the provider, so resolveServiceTransition must refuse
          // to move a succeeded attempt backwards or touch its stamps.
          for (const lower of ["processing", "pending"] as const) {
            fake.setStatus(paymentId, lower);
            const regressed = await deliverEvent(store.key, { paymentId, status: lower });
            expect(regressed.status).toBe(200);
            expect(regressed.body.outcome).not.toBe("duplicate");
            expect(await attemptStamp(created.paymentAttemptPublicId)).toEqual(settledStamp);
          }

          const replay = await deliverEvent(store.key, {
            paymentId,
            status: "succeeded",
            eventId: earlyEventId,
            occurredAt: earlyAt,
          });
          expect(replay).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
          expect(await attemptStamp(created.paymentAttemptPublicId)).toEqual(settledStamp);
          const [applied] = await sqlClient<{ applied: number }[]>`
            select count(*)::int as applied
            from qos.storefront_checkout_provider_events
            where provider_event_id = ${earlyEventId} and processing_status <> 'received'`;
          expect(applied.applied).toBe(1);
          const [counts] = await sqlClient<{ total: number; succeeded: number }[]>`
            select count(*)::int as total,
                   count(*) filter (where status = 'succeeded')::int as succeeded
            from qos.storefront_checkout_payment_attempts
            where basket_id = ${row.basketId}`;
          expect(counts).toEqual({ total: 1, succeeded: 1 });
          expect(fake.intents.size).toBe(1);
          expect(fake.requests.filter((request) => request.method === "POST" && request.path === "/v1/payment-intents")).toHaveLength(1);
          await expectSinglePaidOrder(store, created.paymentAttemptPublicId);
        } else {
          const started = await startStripeCheckout(store);
          const terminalId = `evt_terminal_${randomUUID()}`;
          const completed = await stripeEvent(
            "checkout.session.completed",
            started.input,
            started.sessionId,
            terminalId,
          );
          expect(completed.status).toBe(200);
          const lateExpired = await stripeEvent(
            "checkout.session.expired",
            started.input,
            started.sessionId,
            `evt_late_${randomUUID()}`,
          );
          expect(lateExpired.status).toBe(200);
          const replay = await stripeEvent(
            "checkout.session.completed",
            started.input,
            started.sessionId,
            terminalId,
          );
          expect(replay.status).toBe(200);
          expect(replay.body.duplicate).toBe(true);
          const settled = await loadAttempt(started.created.paymentAttemptPublicId);
          expect(settled.status).toBe("succeeded");
          const [counts] = await sqlClient<{ total: number; succeeded: number }[]>`
            select count(*)::int as total,
                   count(*) filter (where status = 'succeeded')::int as succeeded
            from qos.storefront_checkout_payment_attempts
            where basket_id = ${settled.basketId}`;
          expect(counts).toEqual({ total: 1, succeeded: 1 });
          await expectSinglePaidOrder(store, started.created.paymentAttemptPublicId);
        }
      },
    );

    it.each(isolationMatrix)(
      "%s %s: missed callback plus provider timeout or HTTP 503 recovers to one financial action and one fulfilment",
      async (storeKey, owner) => {
        const store = storeKey === "quotes" ? quotes : azur;
        if (owner === "payments_service") {
          const fake = newFake();
          const checkout = await startCheckout(store);
          const created = await pay(checkout, owner, fake);
          const row = await loadAttempt(created.paymentAttemptPublicId);
          const paymentId = row.paymentsPaymentId!;
          const eventId = randomUUID();
          const occurredAt = new Date().toISOString();
          fake.setStatus(paymentId, "succeeded");
          fake.setReadBehaviour("server_error");
          const missed = await deliverEvent(store.key, { paymentId, status: "succeeded", eventId, occurredAt });
          expect(missed.status).toBe(503);
          expect((await loadAttempt(created.paymentAttemptPublicId)).status).not.toBe("succeeded");
          fake.setReadBehaviour("ok");
          const recovered = await deliverEvent(store.key, { paymentId, status: "succeeded", eventId, occurredAt });
          expect(recovered).toMatchObject({ status: 200, body: { outcome: "applied" } });
          const outcome = await getAuthenticatedPaymentOutcome(
            db,
            checkout.request,
            checkout.context,
            created.paymentAttemptPublicId,
            { paymentsClient: paymentsClient(fake) },
          );
          expect(outcome.status).toBe("succeeded");
          const settled = await loadAttempt(created.paymentAttemptPublicId);
          expect(settled.status).toBe("succeeded");
          const duplicate = await deliverEvent(store.key, { paymentId, status: "succeeded", eventId, occurredAt });
          expect(duplicate).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
          expect((await loadAttempt(created.paymentAttemptPublicId)).updatedAt).toEqual(settled.updatedAt);
          expect(fake.intents.size).toBe(1);
          expect(fake.requests.filter((request) => request.method === "POST" && request.path === "/v1/payment-intents")).toHaveLength(1);

          // Lost response: Payments applies the first refund, then the
          // response times out. Only the idempotency key can stop a retry
          // from refunding twice.
          const innerFetch = fake.fetch;
          let refundPosts = 0;
          Object.assign(fake, {
            fetch: (async (input: string | URL | Request, init?: RequestInit) => {
              const url = new URL(input instanceof Request ? input.url : input.toString());
              if ((init?.method ?? "GET") === "POST" && url.pathname.endsWith("/refunds")) {
                refundPosts += 1;
                if (refundPosts === 1) {
                  await innerFetch(input, init);
                  throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
                }
              }
              return innerFetch(input, init);
            }) as typeof fetch,
          });
          const refundOnce = () =>
            staffRefund(store.tenantId, store.adminSubject, created.paymentAttemptPublicId, {
              operationId: `refund_recov_${store.key}`,
            });
          const firstRefund = await refundOnce();
          expect(firstRefund.status).toBe(200);
          expectStaffPrivate(firstRefund.headers);
          expect((firstRefund.body.refund as Json).status).toBe("unknown");
          expect(fake.refunds.size).toBe(1);
          const retryRefund = await refundOnce();
          expect(retryRefund.status).toBe(200);
          expect(retryRefund.body).toMatchObject({ refund: { refundPublicId: (firstRefund.body.refund as Json).refundPublicId } });
          expect(refundPosts).toBe(2);
          const refundRequests = fake.requests.filter(
            (request) => request.method === "POST" && request.path.endsWith("/refunds"),
          );
          expect(refundRequests).toHaveLength(2);
          const [firstKey, retryKey] = refundRequests.map((request) => request.headers["idempotency-key"]);
          expect(firstKey).toEqual(expect.any(String));
          expect(retryKey).toBe(firstKey);
          expect(fake.refunds.size).toBe(1);
          const [providerRefund] = [...fake.refunds.values()];
          const refundRows = await sqlClient<{ status: string; provider_refund_reference: string | null }[]>`
            select status, provider_refund_reference
            from qos.storefront_checkout_payment_refunds
            where payment_attempt_id = ${row.id}`;
          expect(refundRows).toHaveLength(1);
          expect(refundRows[0].status).toBe((retryRefund.body.refund as Json).status);
          expect(["submitted", "succeeded"]).toContain(refundRows[0].status);
          expect(providerRefund.idempotencyKey).toBe(firstKey);
          expect(refundRows[0].provider_refund_reference).toBe(providerRefund.id);

          const [counts] = await sqlClient<{ total: number; succeeded: number }[]>`
            select count(*)::int as total,
                   count(*) filter (where status = 'succeeded')::int as succeeded
            from qos.storefront_checkout_payment_attempts
            where basket_id = ${row.basketId}`;
          expect(counts).toEqual({ total: 1, succeeded: 1 });
          await expectSinglePaidOrder(store, created.paymentAttemptPublicId);
        } else {
          const started = await startStripeCheckout(store);
          const publicId = started.created.paymentAttemptPublicId;
          expect((await loadAttempt(publicId)).status).toBe("provider_handoff");

          // Missed callback: the webhook never arrives, so the customer's
          // return triggers a Stripe session lookup. The first lookup hits a
          // Stripe 503; the next one recovers the completed session.
          const lookups: string[] = [];
          const sessions = Object.getPrototypeOf(
            new Stripe("sk_test_qos257_lookup_spy").checkout.sessions,
          ) as { retrieve: (id: string) => Promise<unknown> };
          vi.spyOn(sessions, "retrieve").mockImplementation(async (id: string) => {
            lookups.push(id);
            if (lookups.length === 1) {
              throw new Stripe.errors.StripeAPIError({ message: "Service Unavailable", statusCode: 503 });
            }
            return {
              id,
              object: "checkout.session",
              status: "complete",
              payment_status: "paid",
              livemode: false,
              amount_total: started.input.quote.totalMinor,
              currency: started.input.quote.currency.toLowerCase(),
              metadata: { tenant_id: started.input.tenantId, payment_attempt_public_id: publicId },
            };
          });
          // The session lookup settles in its own transaction while the read
          // is open, so it needs the app pool (the test client has one connection).
          const readOutcome = () =>
            getAuthenticatedPaymentOutcome(appDb, started.checkout.request, started.checkout.context, publicId);

          await expect(readOutcome()).rejects.toMatchObject({ statusCode: 503 });
          expect(lookups).toEqual([started.sessionId]);
          const afterFault = await attemptStamp(publicId);
          expect(afterFault).toMatchObject({ status: "provider_handoff", reconciledAt: null });
          const [faultEvents] = await sqlClient<{ total: number }[]>`
            select count(*)::int as total
            from qos.storefront_checkout_provider_events
            where payload_summary->>'paymentAttemptPublicId' = ${publicId}`;
          expect(faultEvents.total).toBe(0);

          const recoveredOutcome = await readOutcome();
          expect(recoveredOutcome.status).toBe("succeeded");
          expect(lookups).toEqual([started.sessionId, started.sessionId]);
          const reconciled = await attemptStamp(publicId);
          expect(reconciled).toMatchObject({
            status: "succeeded",
            lastProviderEventId: `evt_lookup_${started.sessionId}`,
          });
          expect(reconciled.reconciledAt).not.toBeNull();

          // Once terminal, further reads use the stored outcome and never call Stripe again.
          expect((await readOutcome()).status).toBe("succeeded");
          expect(lookups).toHaveLength(2);
          expect(await attemptStamp(publicId)).toEqual(reconciled);

          // The late webhook and its replay settle nothing new.
          const eventId = `evt_late_${randomUUID()}`;
          const late = await stripeEvent("checkout.session.completed", started.input, started.sessionId, eventId);
          expect(late.status).toBe(200);
          const lateStamp = await attemptStamp(publicId);
          expect(lateStamp).toMatchObject({ status: "succeeded", reconciledAt: reconciled.reconciledAt });
          const replay = await stripeEvent("checkout.session.completed", started.input, started.sessionId, eventId);
          expect(replay.status).toBe(200);
          expect(replay.body.duplicate).toBe(true);
          expect(await attemptStamp(publicId)).toEqual(lateStamp);

          const [counts] = await sqlClient<{ total: number; succeeded: number }[]>`
            select count(*)::int as total,
                   count(*) filter (where status = 'succeeded')::int as succeeded
            from qos.storefront_checkout_payment_attempts
            where basket_id = ${(await loadAttempt(publicId)).basketId}`;
          expect(counts).toEqual({ total: 1, succeeded: 1 });
          await expectSinglePaidOrder(store, publicId);
        }
      },
    );

    it.each(["quotes", "azur"] as const)(
      "%s: process restart and inbox signing-key rotation reject the old secret and settle once",
      async (storeKey) => {
        const store = storeKey === "quotes" ? quotes : azur;
        const fake = newFake();
        const checkout = await startCheckout(store);
        const created = await pay(checkout, "payments_service", fake);
        const row = await loadAttempt(created.paymentAttemptPublicId);
        const paymentId = row.paymentsPaymentId!;
        fake.setStatus(paymentId, "succeeded");

        const rotatedKey = randomBytes(32);
        process.env.PAYMENTS_SERVICE_EVENT_SIGNING_SECRET = `whsec_${rotatedKey.toString("base64")}`;

        const stale = await deliverEvent(store.key, { paymentId, status: "succeeded" }, { key: EVENT_KEY });
        expect(stale.status).toBe(401);
        expect((await loadAttempt(created.paymentAttemptPublicId)).status).toBe(row.status);

        const applied = await deliverEvent(store.key, { paymentId, status: "succeeded" }, { key: rotatedKey });
        expect(applied).toMatchObject({ status: 200, body: { outcome: "applied" } });
        const settled = await loadAttempt(created.paymentAttemptPublicId);
        expect(settled.status).toBe("succeeded");

        const duplicate = await deliverEvent(
          store.key,
          {
            paymentId,
            status: "succeeded",
            eventId: applied.eventId,
            occurredAt: JSON.parse(applied.rawBody).occurred_at as string,
          },
          { key: rotatedKey },
        );
        expect(duplicate).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
        expect((await loadAttempt(created.paymentAttemptPublicId)).updatedAt).toEqual(settled.updatedAt);
        expect(fake.intents.size).toBe(1);
        const [counts] = await sqlClient<{ succeeded: number }[]>`
          select count(*) filter (where status = 'succeeded')::int as succeeded
          from qos.storefront_checkout_payment_attempts
          where basket_id = ${row.basketId}`;
        expect(counts.succeeded).toBe(1);
      },
    );

    it("rotated Stripe webhook secret rejects the old key, settles a pending legacy attempt once and dedupes a true replay", async () => {
      const started = await startStripeCheckout(quotes);
      const publicId = started.created.paymentAttemptPublicId;
      const oldSecret = process.env.STRIPE_WEBHOOK_SECRET!;
      const newSecret = randomBytes(32).toString("hex");
      vi.stubEnv("STRIPE_WEBHOOK_SECRET", newSecret);
      const before = await attemptStamp(publicId);
      const eventsBefore = (await ledger()).events;

      const eventId = `evt_rotated_${randomUUID()}`;
      const stale = await stripeEvent("checkout.session.completed", started.input, started.sessionId, eventId, oldSecret);
      expect(stale).toMatchObject({ status: 400, body: { error: "Invalid Stripe webhook signature." } });
      expect(await attemptStamp(publicId)).toEqual(before);
      expect(before.status).toBe("provider_handoff");
      expect((await ledger()).events).toBe(eventsBefore);

      const applied = await stripeEvent("checkout.session.completed", started.input, started.sessionId, eventId, newSecret);
      expect(applied.status).toBe(200);
      expect(applied.body.duplicate).toBe(false);
      const settled = await attemptStamp(publicId);
      expect(settled).toMatchObject({ status: "succeeded", lastProviderEventId: eventId });

      // True duplicate: Stripe redelivers the same event ID.
      const replay = await stripeEvent("checkout.session.completed", started.input, started.sessionId, eventId, newSecret);
      expect(replay).toMatchObject({ status: 200, body: { duplicate: true } });
      expect(await attemptStamp(publicId)).toEqual(settled);

      // A second, distinct completion event for the same session keeps the original settlement time.
      const distinct = await stripeEvent(
        "checkout.session.completed",
        started.input,
        started.sessionId,
        `evt_rotated_${randomUUID()}`,
        newSecret,
      );
      expect(distinct.status).toBe(200);
      const after = await attemptStamp(publicId);
      expect(after.status).toBe("succeeded");
      expect(after.reconciledAt).toBe(settled.reconciledAt);
      expect((await ledger()).events).toBe(eventsBefore + 2);
      await expectSinglePaidOrder(quotes, publicId);
    });
  });
});
