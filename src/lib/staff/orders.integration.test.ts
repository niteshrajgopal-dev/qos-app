import { randomBytes, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as staffOrdersGET } from "@/app/api/tenants/[tenantId]/staff/orders/route";
import { GET as staffWorkspaceGET } from "@/app/api/tenants/[tenantId]/staff/workspace/route";
import { POST as paymentsWebhookPOST } from "@/app/api/webhooks/payments/route";
import { POST as stripeWebhookPOST } from "@/app/api/webhooks/stripe/checkout/route";
import {
  customerAuthUsers,
  staffIdentities,
  staffLocationScopes,
  staffMemberships,
  storefrontCheckoutPaymentAttempts,
  storefrontCheckoutPaymentRefunds,
  storefronts,
} from "@/db/schema";
import { grantRoleMembership, hasIntegrationDatabase, integrationDatabaseUrl, resetAndMigrate } from "@/db/test-utils";
import {
  getCustomerAccountBasket,
  upsertCustomerAccountBasketLine,
} from "@/lib/basket/customer-basket";
import { publishDraftMenuToLocations } from "@/lib/catalogue/menu-publish";
import { createDraftMenu } from "@/lib/catalogue/menus";
import { createDraftProduct } from "@/lib/catalogue/products";
import { approveProductTranslation } from "@/lib/catalogue/translation-approval";
import { createAuthenticatedPaymentAttempt } from "@/lib/checkout/checkout-payment-attempt";
import {
  getAuthenticatedPaymentOutcome,
  reconcileLabelledFixturePaymentOutcome,
} from "@/lib/checkout/checkout-payment-outcome";
import { issueAuthenticatedCheckoutQuote } from "@/lib/checkout/checkout-quote";
import * as stripeProvider from "@/lib/checkout/stripe-provider";
import { getCustomerAuth } from "@/lib/customer/auth-server";
import { createPaymentsServiceClient, type PaymentsStatus } from "@/lib/payments-service/client";
import type { PaymentsMerchantKey } from "@/lib/payments-service/config";
import { signPaymentsEvent } from "@/lib/payments-service/event-signature";
import {
  createFakePaymentsService,
  makeTestAccessToken,
  TEST_PAYMENTS_API_CONFIG,
} from "@/lib/payments-service/test-support";
import { QUOTES_STOREFRONT_PUBLIC_ID } from "@/lib/seed/constants";
import { defaultStorefrontDraftConfig } from "@/lib/storefront/default-theme";
import {
  assignPublishedCollection,
  createStorefront,
  publishStorefrontRelease,
  registerStorefrontDomain,
} from "@/lib/storefront/storefronts";
import {
  isExceptionOrder,
  isPaidOrder,
  paidObligationKey,
  type StaffOrder,
  type StaffOrdersSummary,
} from "@/lib/staff/orders";
import { flowerTenantFixture, quotesTenantFixture } from "@/lib/tenant/fixtures";
import { createQuotesTwoLocationTenant } from "@/lib/tenant/fixtures-two-locations";
import { createTenantHierarchy } from "@/lib/tenant/repository";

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

type SeededStore = {
  key: "quotes" | "azur";
  tenantId: string;
  storefrontPublicId: string;
  locationAPublicId: string;
  locationBPublicId: string | null;
  productPublicId: string;
  adminSubject: string;
  scopedSubject: string;
};

function extractSessionCookie(setCookieHeader: string | null) {
  const match = setCookieHeader?.match(/better-auth\.session_token=([^;]+)/);
  return match ? `better-auth.session_token=${match[1]}` : "";
}

type OrdersBody = {
  orders?: StaffOrder[];
  summary?: StaffOrdersSummary | null;
  nextCursor?: string | null;
  error?: string;
};

function asJson(response: Response) {
  return response.json() as Promise<OrdersBody>;
}

integrationDescribe("authoritative staff orders (QOS-256)", () => {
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
    await grantRoleMembership(sqlClient, "qos", "qos_app");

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

  async function seedQuotes(): Promise<SeededStore> {
    const hierarchy = await createQuotesTwoLocationTenant(db);
    const adminSubject = "admin.orders.quotes@test";
    const scopedSubject = "user.orders.hbz@test";
    const admin = await seedMember(hierarchy.tenant.id, adminSubject, "administrator");
    await seedMember(hierarchy.tenant.id, scopedSubject, "user", [hierarchy.locationA.id]);

    const product = await createDraftProduct(db, hierarchy.tenant.id, admin, {
      internalName: "orders-flat-white",
      translations: {
        en: { displayName: "Flat white", description: "Coffee" },
        ar: { displayName: "فلات وايت", description: "قهوة" },
      },
      defaultVariant: { amountMinor: 1800, currency: "AED" },
    });
    const menu = await createDraftMenu(db, hierarchy.tenant.id, admin, {
      internalName: "orders-menu",
      locationIds: [hierarchy.locationA.id, hierarchy.locationB.id],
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
      await approveProductTranslation(db, hierarchy.tenant.id, adminSubject, product.publicId, locale, {
        expectedTranslationVersion: product.translations[locale].translationVersion,
      });
    }
    await publishDraftMenuToLocations(db, hierarchy.tenant.id, adminSubject, menu.publicId, {
      locationIds: [hierarchy.locationA.id, hierarchy.locationB.id],
    });

    const created = await createStorefront(db, hierarchy.tenant.id, {
      brandPublicId: hierarchy.brand.publicId,
      internalName: "Quotes orders storefront",
      slug: "quotes-orders",
      defaultLocale: "en",
      supportedLocales: ["en", "ar"],
      draftConfig: defaultStorefrontDraftConfig("hospitality"),
      locationPublicIds: [hierarchy.locationA.publicId, hierarchy.locationB.publicId],
    });
    await db.update(storefronts).set({ publicId: QUOTES_STOREFRONT_PUBLIC_ID }).where(eq(storefronts.publicId, created.publicId));
    await registerStorefrontDomain(db, hierarchy.tenant.id, QUOTES_STOREFRONT_PUBLIC_ID, {
      hostname: "quotes-orders.dev.qosapp.com",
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
      productPublicId: product.publicId,
      adminSubject,
      scopedSubject,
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
    const adminSubject = "admin.orders.azur@test";
    const admin = await seedMember(hierarchy.tenant.id, adminSubject, "administrator", [hierarchy.location.id]);

    const product = await createDraftProduct(db, hierarchy.tenant.id, admin, {
      internalName: "azur-flat-white",
      translations: {
        en: { displayName: "Flat white", description: "Coffee" },
        ar: { displayName: "فلات وايت", description: "قهوة" },
      },
      defaultVariant: { amountMinor: 1800, currency: "AED" },
    });
    const menu = await createDraftMenu(db, hierarchy.tenant.id, admin, {
      internalName: "azur-menu",
      locationIds: [hierarchy.location.id],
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
      await approveProductTranslation(db, hierarchy.tenant.id, adminSubject, product.publicId, locale, {
        expectedTranslationVersion: product.translations[locale].translationVersion,
      });
    }
    await publishDraftMenuToLocations(db, hierarchy.tenant.id, adminSubject, menu.publicId, {
      locationIds: [hierarchy.location.id],
    });

    const created = await createStorefront(db, hierarchy.tenant.id, {
      brandPublicId: hierarchy.brand.publicId,
      internalName: "Azur orders storefront",
      slug: "azur-orders",
      defaultLocale: "en",
      supportedLocales: ["en", "ar"],
      draftConfig: defaultStorefrontDraftConfig("hospitality"),
      locationPublicIds: [hierarchy.location.publicId],
    });
    await db.update(storefronts).set({ publicId: "stf_azur_08f83237" }).where(eq(storefronts.publicId, created.publicId));
    await registerStorefrontDomain(db, hierarchy.tenant.id, "stf_azur_08f83237", {
      hostname: "azur-orders.dev.qosapp.com",
      domainType: "platform_subdomain",
      lifecycleStatus: "active",
      isPrimary: true,
    });
    await assignPublishedCollection(
      db,
      hierarchy.tenant.id,
      "stf_azur_08f83237",
      hierarchy.location.publicId,
      menu.publicId,
    );
    await publishStorefrontRelease(db, hierarchy.tenant.id, "stf_azur_08f83237", adminSubject);

    return {
      key: "azur",
      tenantId: hierarchy.tenant.id,
      storefrontPublicId: "stf_azur_08f83237",
      locationAPublicId: hierarchy.location.publicId,
      locationBPublicId: null,
      productPublicId: product.publicId,
      adminSubject,
      scopedSubject: adminSubject,
    };
  }

  async function seedFlowers() {
    const hierarchy = await createTenantHierarchy(db, flowerTenantFixture());
    const adminSubject = "admin.orders.flowers@test";
    await seedMember(hierarchy.tenant.id, adminSubject, "administrator", [hierarchy.location.id]);
    return { tenantId: hierarchy.tenant.id, adminSubject };
  }

  async function startCheckout(store: SeededStore, locationPublicId = store.locationAPublicId) {
    customerCounter += 1;
    const email = `orders-${store.key}-${customerCounter}@example.com`;
    const auth = getCustomerAuth();
    await auth.api.signUpEmail({ body: { email, password: "Password123!", name: `Orders customer ${customerCounter}` } });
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
      operationId: `quote_orders_${customerCounter}`,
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
    const timestamp = Math.floor(Date.now() / 1000);
    const response = await paymentsWebhookPOST(
      new Request("http://localhost/api/webhooks/payments", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": eventId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signPaymentsEvent(EVENT_KEY, eventId, timestamp, Buffer.from(body)),
        },
        body,
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, eventId };
  }

  async function succeedService(
    store: SeededStore,
    fake: ReturnType<typeof createFakePaymentsService>,
    paymentId: string,
    status: PaymentsStatus = "succeeded",
  ) {
    fake.setStatus(paymentId, status);
    return deliverEvent(store.key, { paymentId, status });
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
    const secret = process.env.STRIPE_WEBHOOK_SECRET!;
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
    const response = await stripeWebhookPOST(
      new Request("http://localhost/api/webhooks/stripe/checkout", {
        method: "POST",
        body: payload,
        headers: { "stripe-signature": signature },
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  function stripeCompleted(input: stripeProvider.StripeCheckoutSessionInput, sessionId: string, eventId?: string) {
    return stripeEvent("checkout.session.completed", input, sessionId, eventId);
  }

  async function startStripeCheckout(store: SeededStore) {
    const fake = newFake();
    const checkout = await startCheckout(store);
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", randomBytes(32).toString("hex"));
    vi.stubEnv("STRIPE_SECRET_KEY", `sk_test_${randomUUID()}`);
    const sessionId = `cs_test_${randomUUID()}`;
    const stripe = vi.spyOn(stripeProvider, "createStripeCheckoutSession").mockResolvedValue(sandboxSession(sessionId));
    const created = await pay(checkout, "legacy_qos", fake);
    return { checkout, created, sessionId, input: stripe.mock.calls[0][0] };
  }

  /** Attempt rows for one basket, counted straight from the table. */
  async function attemptCounts(basketId: string) {
    const [row] = await sqlClient<{ total: number; succeeded: number }[]>`
      select count(*)::int as total,
             count(*) filter (where status = 'succeeded')::int as succeeded
      from qos.storefront_checkout_payment_attempts
      where basket_id = ${basketId}`;
    return { total: row.total, succeeded: row.succeeded };
  }

  /** Inbox (Payments) or processed-event (Stripe) rows for one provider event id. */
  async function providerEventRows(provider: "payments_service" | "stripe", providerEventId: string) {
    const rows = await sqlClient<{ processing_status: string; payment_attempt_id: string | null }[]>`
      select processing_status, payment_attempt_id
      from qos.storefront_checkout_provider_events
      where provider = ${provider} and provider_event_id = ${providerEventId}`;
    return rows.map((row) => ({ processingStatus: row.processing_status, paymentAttemptId: row.payment_attempt_id }));
  }

  async function providerEventCountForAttempt(attemptId: string) {
    const [row] = await sqlClient<{ total: number }[]>`
      select count(*)::int as total
      from qos.storefront_checkout_provider_events
      where payment_attempt_id = ${attemptId}`;
    return row.total;
  }

  async function callStaffRoute(
    route: (request: Request, context: { params: Promise<{ tenantId: string }> }) => Promise<Response>,
    path: string,
    tenantId: string,
    subject: string | null,
    query: Record<string, string>,
  ) {
    if (subject) {
      staffMocks.requireStaffIdentity.mockResolvedValue({ subject, email: subject });
    }
    const search = new URLSearchParams(query).toString();
    const response = await route(
      new Request(`http://localhost/api/tenants/${tenantId}/staff/${path}?${search}`),
      { params: Promise.resolve({ tenantId }) },
    );
    return { status: response.status, headers: response.headers, body: await asJson(response) };
  }

  function listOrders(tenantId: string, subject: string, branch: string, query: Record<string, string> = {}) {
    return callStaffRoute(staffOrdersGET, "orders", tenantId, subject, { branch, ...query });
  }

  function listWorkspaceOrders(tenantId: string, subject: string, query: Record<string, string> = {}) {
    return callStaffRoute(staffWorkspaceGET, "workspace", tenantId, subject, { section: "orders", ...query });
  }

  function expectPrivate(headers: Headers) {
    expect(headers.get("cache-control")).toBe("private, no-store");
  }

  function paidRows(orders: StaffOrder[] | undefined, basketPublicId: string, basketVersion: number) {
    return (orders ?? []).filter(
      (order) => order.basketPublicId === basketPublicId && order.basketVersion === basketVersion && order.paymentStatus === "succeeded",
    );
  }


  it("returns 401 with no order payload when there is no staff session", async () => {
    vi.stubEnv("STAFF_BETTER_AUTH_SECRET", "qos256-orders-route-secret-qos256-orders");
    const actual = await vi.importActual<typeof import("@/lib/staff/auth")>("@/lib/staff/auth");
    staffMocks.requireStaffIdentity.mockImplementation(actual.requireStaffIdentity);

    const anonymous = await callStaffRoute(staffOrdersGET, "orders", quotes.tenantId, null, { branch: "all" });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.orders).toBeUndefined();
    expectPrivate(anonymous.headers);

    const workspace = await callStaffRoute(staffWorkspaceGET, "workspace", quotes.tenantId, null, { section: "orders" });
    expect(workspace.status).toBe(401);
    expect(workspace.body.orders).toBeUndefined();
    expectPrivate(workspace.headers);
  });

  it.each([
    ["quotes", "payments_service"] as const,
    ["azur", "payments_service"] as const,
    ["quotes", "legacy_qos"] as const,
    ["azur", "legacy_qos"] as const,
  ])(
    "%s %s: duplicate webhook, replayed outcome and late callback still yield one paid order",
    async (storeKey, owner) => {
      const store = storeKey === "quotes" ? quotes : azur;
      const fake = newFake();
      const checkout = await startCheckout(store);
      const created = await pay(checkout, owner, fake);
      expect(created.processingOwner).toBe(owner);
      const id = created.paymentAttemptPublicId;
      const row = await loadAttempt(id);

      if (owner === "payments_service") {
        const paymentId = row.paymentsPaymentId!;
        const occurredAt = new Date().toISOString();
        fake.setStatus(paymentId, "succeeded");
        const first = await deliverEvent(store.key, { paymentId, status: "succeeded", occurredAt });
        expect(first.status).toBe(200);
        expect(first.body).toEqual({ received: true, outcome: "applied" });
        const settled = await loadAttempt(id);
        expect(settled.status).toBe("succeeded");
        expect(settled.reconciledAt).toBeInstanceOf(Date);

        const duplicate = await deliverEvent(store.key, { paymentId, status: "succeeded", eventId: first.eventId, occurredAt });
        expect(duplicate.status).toBe(200);
        expect(duplicate.body).toEqual({ received: true, outcome: "duplicate" });
        const afterDuplicate = await loadAttempt(id);
        expect(afterDuplicate.updatedAt).toEqual(settled.updatedAt);
        expect(afterDuplicate.reconciledAt).toEqual(settled.reconciledAt);
        expect(afterDuplicate.lastProviderEventId).toBe(first.eventId);
        expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 1 });
        expect(await providerEventRows("payments_service", first.eventId)).toEqual([
          { processingStatus: "processed", paymentAttemptId: row.id },
        ]);

        // Same event id with a different body is a conflict, never applied.
        const conflicting = await deliverEvent(store.key, { paymentId, status: "failed", eventId: first.eventId, occurredAt });
        expect(conflicting.status).toBe(409);
        expect(await loadAttempt(id)).toMatchObject({
          status: "succeeded",
          updatedAt: settled.updatedAt,
          reconciledAt: settled.reconciledAt,
        });
        expect(await providerEventRows("payments_service", first.eventId)).toHaveLength(1);

        // The late callback is read before any outcome refresh could re-sync it.
        const late = await deliverEvent(store.key, { paymentId, status: "processing" });
        expect(late.status).toBe(200);
        // The authoritative Payments read still says succeeded, so the callback
        // is applied as a no-op; it never regresses the settled attempt.
        expect(late.body).toEqual({ received: true, outcome: "applied" });
        const afterLate = await loadAttempt(id);
        expect(afterLate.status).toBe("succeeded");
        expect(afterLate.reconciledAt).toEqual(settled.reconciledAt);
        expect(afterLate.needsReconciliation).toBe(false);
        expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 1 });
        expect(await providerEventRows("payments_service", late.eventId)).toEqual([
          { processingStatus: "processed", paymentAttemptId: row.id },
        ]);
        expect(await providerEventCountForAttempt(row.id)).toBe(2);
      } else {
        const fixtureEventId = `evt_orders_${randomUUID()}`;
        const first = await reconcileLabelledFixturePaymentOutcome(db, {
          tenantId: store.tenantId,
          paymentAttemptPublicId: id,
          outcome: "succeeded",
          fixtureEventId,
        });
        expect(first.status).toBe("succeeded");
        const settled = await loadAttempt(id);
        expect(settled.status).toBe("succeeded");
        expect(settled.reconciledAt).toBeInstanceOf(Date);

        const replay = await reconcileLabelledFixturePaymentOutcome(db, {
          tenantId: store.tenantId,
          paymentAttemptPublicId: id,
          outcome: "succeeded",
          fixtureEventId,
        });
        expect(replay).toEqual(JSON.parse(JSON.stringify(first)));
        const afterReplay = await loadAttempt(id);
        expect(afterReplay.updatedAt).toEqual(settled.updatedAt);
        expect(afterReplay.reconciledAt).toEqual(settled.reconciledAt);
        expect(afterReplay.lastProviderEventId).toBe(fixtureEventId);
        expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 1 });
        expect(await providerEventRows("stripe", fixtureEventId)).toEqual([
          { processingStatus: "processed", paymentAttemptId: row.id },
        ]);

        // A late cancellation after success keeps the terminal success.
        const lateEventId = `evt_orders_late_${randomUUID()}`;
        const late = await reconcileLabelledFixturePaymentOutcome(db, {
          tenantId: store.tenantId,
          paymentAttemptPublicId: id,
          outcome: "cancelled",
          fixtureEventId: lateEventId,
        });
        expect(late.status).toBe("succeeded");
        const afterLate = await loadAttempt(id);
        expect(afterLate.status).toBe("succeeded");
        expect(afterLate.reconciledAt).toEqual(settled.reconciledAt);
        expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 1 });
        expect(await providerEventCountForAttempt(row.id)).toBe(2);
      }

      const outcome = await getAuthenticatedPaymentOutcome(
        db,
        checkout.request,
        checkout.context,
        id,
        owner === "payments_service" ? { paymentsClient: paymentsClient(fake) } : {},
      );
      expect(outcome.status).toBe("succeeded");
      expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 1 });

      const listed = await listOrders(store.tenantId, store.adminSubject, store.locationAPublicId);
      expect(listed.status).toBe(200);
      expectPrivate(listed.headers);
      const paid = paidRows(listed.body.orders, checkout.quote.basketPublicId, checkout.quote.basketVersion);
      expect(paid).toHaveLength(1);
      expect(new Set(paid.map(paidObligationKey)).size).toBe(1);
      expect(paid[0]).toMatchObject({
        paymentAttemptPublicId: id,
        processingOwner: owner,
        provider: "stripe",
        providerMode: owner === "payments_service" ? "sandbox" : "fixture",
        locationPublicId: store.locationAPublicId,
        amountMinor: checkout.quote.totalMinor,
        currency: "AED",
        channel: "online_store",
        fulfilment: "collection",
        exception: null,
        duplicateOfPaymentAttemptPublicId: null,
      });
      expect(isPaidOrder(paid[0])).toBe(true);
      expect(JSON.stringify(listed.body)).not.toContain("QO-10428");
    },
  );

  it("keeps one legacy Stripe fulfilment when the simulated checkout.session.completed event is delivered twice", async () => {
    const { checkout, created, sessionId, input } = await startStripeCheckout(quotes);
    const row = await loadAttempt(created.paymentAttemptPublicId);
    const eventId = `evt_${randomUUID()}`;

    const first = await stripeCompleted(input, sessionId, eventId);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ received: true, duplicate: false, status: "succeeded", ignoredDueToTerminal: false });
    const settled = await loadAttempt(created.paymentAttemptPublicId);
    expect(settled.status).toBe("succeeded");
    expect(settled.reconciledAt).toBeInstanceOf(Date);

    const second = await stripeCompleted(input, sessionId, eventId);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ received: true, duplicate: true });
    const afterDuplicate = await loadAttempt(created.paymentAttemptPublicId);
    expect(afterDuplicate.updatedAt).toEqual(settled.updatedAt);
    expect(afterDuplicate.reconciledAt).toEqual(settled.reconciledAt);
    expect(afterDuplicate.lastProviderEventId).toBe(eventId);
    expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 1 });
    expect(await providerEventRows("stripe", eventId)).toEqual([
      { processingStatus: "processed", paymentAttemptId: row.id },
    ]);
    expect(await providerEventCountForAttempt(row.id)).toBe(1);

    await getAuthenticatedPaymentOutcome(db, checkout.request, checkout.context, created.paymentAttemptPublicId);
    expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 1 });

    const listed = await listOrders(quotes.tenantId, quotes.adminSubject, quotes.locationAPublicId);
    const paid = paidRows(listed.body.orders, checkout.quote.basketPublicId, checkout.quote.basketVersion);
    expect(paid).toHaveLength(1);
    expect(paid[0].processingOwner).toBe("legacy_qos");
    expect(paid[0].providerMode).toBe("sandbox");
    expect(paid[0].paymentAttemptPublicId).toBe(created.paymentAttemptPublicId);
    expect(isPaidOrder(paid[0])).toBe(true);
  });

  it("reports no paid order for a cancelled legacy checkout and one paid order when a payments_service attempt settles after the flag rolls back", async () => {
    const fake = newFake();
    const cancelledCheckout = await startCheckout(quotes);
    const cancelledPay = await pay(cancelledCheckout, "legacy_qos", fake);
    await reconcileLabelledFixturePaymentOutcome(db, {
      tenantId: quotes.tenantId,
      paymentAttemptPublicId: cancelledPay.paymentAttemptPublicId,
      outcome: "cancelled",
    });

    const live = await startCheckout(quotes);
    const opened = await pay(live, "payments_service", fake);
    expect(opened.processingOwner).toBe("payments_service");
    process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "false";
    const row = await loadAttempt(opened.paymentAttemptPublicId);
    await succeedService(quotes, fake, row.paymentsPaymentId!);

    const listed = await listOrders(quotes.tenantId, quotes.adminSubject, quotes.locationAPublicId);
    expect(paidRows(listed.body.orders, cancelledCheckout.quote.basketPublicId, cancelledCheckout.quote.basketVersion)).toHaveLength(0);
    const paid = paidRows(listed.body.orders, live.quote.basketPublicId, live.quote.basketVersion);
    expect(paid).toHaveLength(1);
    expect(paid[0].processingOwner).toBe("payments_service");
  });

  it("resumes the in-flight payments_service attempt when a legacy_qos attempt starts for the same quote after rollback", async () => {
    const fake = newFake();
    const live = await startCheckout(quotes);
    const opened = await pay(live, "payments_service", fake);
    const row = await loadAttempt(opened.paymentAttemptPublicId);
    expect(["pending", "provider_handoff"]).toContain(row.status);

    // Roll back to legacy while the Payments attempt is still in flight.
    const competing = await pay(live, "legacy_qos", fake);
    expect(competing.paymentAttemptPublicId).toBe(opened.paymentAttemptPublicId);
    expect(competing.processingOwner).toBe("payments_service");
    expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 0 });

    await succeedService(quotes, fake, row.paymentsPaymentId!);
    expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 1 });

    // A further legacy retry replays the settled attempt; it never opens another.
    const retried = await pay(live, "legacy_qos", fake);
    expect(retried).toMatchObject({
      paymentAttemptPublicId: opened.paymentAttemptPublicId,
      processingOwner: "payments_service",
    });
    expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 1 });

    const listed = await listOrders(quotes.tenantId, quotes.adminSubject, quotes.locationAPublicId);
    const obligation = (listed.body.orders ?? []).filter((order) => order.basketPublicId === live.quote.basketPublicId);
    expect(obligation).toHaveLength(1);
    expect(obligation[0]).toMatchObject({ processingOwner: "payments_service", paymentStatus: "succeeded", exception: null });
    expect(isPaidOrder(obligation[0])).toBe(true);
  });

  it("refuses a payments_service attempt for the same quote while a legacy_qos attempt is in flight", async () => {
    const fake = newFake();
    const live = await startCheckout(quotes);
    const opened = await pay(live, "legacy_qos", fake);
    const row = await loadAttempt(opened.paymentAttemptPublicId);

    await expect(pay(live, "payments_service", fake)).rejects.toMatchObject({
      code: "payment_open",
      paymentAttemptPublicId: opened.paymentAttemptPublicId,
    });
    expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 0 });

    await reconcileLabelledFixturePaymentOutcome(db, {
      tenantId: quotes.tenantId,
      paymentAttemptPublicId: opened.paymentAttemptPublicId,
      outcome: "succeeded",
    });
    expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 1 });

    const listed = await listOrders(quotes.tenantId, quotes.adminSubject, quotes.locationAPublicId);
    const paid = paidRows(listed.body.orders, live.quote.basketPublicId, live.quote.basketVersion);
    expect(paid).toHaveLength(1);
    expect(paid[0].processingOwner).toBe("legacy_qos");
  });

  it("legacy_qos: a late checkout.session.completed after checkout.session.expired does not mint a paid order", async () => {
    const { created, sessionId, input } = await startStripeCheckout(quotes);
    const row = await loadAttempt(created.paymentAttemptPublicId);

    const expired = await stripeEvent("checkout.session.expired", input, sessionId);
    expect(expired.status).toBe(200);
    expect(expired.body).toMatchObject({ duplicate: false, status: "expired" });
    const afterExpiry = await loadAttempt(created.paymentAttemptPublicId);
    expect(afterExpiry.status).toBe("expired");

    const lateEventId = `evt_${randomUUID()}`;
    const late = await stripeEvent("checkout.session.completed", input, sessionId, lateEventId);
    expect(late.status).toBe(200);
    expect(late.body).toMatchObject({ duplicate: false, status: "expired", ignoredDueToTerminal: true });
    const afterLate = await loadAttempt(created.paymentAttemptPublicId);
    expect(afterLate.status).toBe("expired");
    expect(afterLate.reconciledAt).toEqual(afterExpiry.reconciledAt);
    expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 0 });
    expect(await providerEventRows("stripe", lateEventId)).toEqual([
      { processingStatus: "ignored", paymentAttemptId: row.id },
    ]);

    const listed = await listOrders(quotes.tenantId, quotes.adminSubject, quotes.locationAPublicId);
    const order = listed.body.orders?.find((item) => item.paymentAttemptPublicId === created.paymentAttemptPublicId);
    expect(order).toMatchObject({ paymentStatus: "expired", paidAt: null });
    expect(isPaidOrder(order!)).toBe(false);
  });

  it("payments_service: a late success after Payments cancelled the attempt is an exception, not paid revenue", async () => {
    const fake = newFake();
    const checkout = await startCheckout(quotes);
    const opened = await pay(checkout, "payments_service", fake);
    const row = await loadAttempt(opened.paymentAttemptPublicId);
    const before = await listOrders(quotes.tenantId, quotes.adminSubject, quotes.locationAPublicId);

    const cancelled = await succeedService(quotes, fake, row.paymentsPaymentId!, "canceled");
    expect(cancelled.body).toEqual({ received: true, outcome: "applied" });
    expect((await loadAttempt(opened.paymentAttemptPublicId)).status).toBe("cancelled");

    const late = await succeedService(quotes, fake, row.paymentsPaymentId!, "succeeded");
    expect(late.status).toBe(200);
    expect(late.body).toEqual({ received: true, outcome: "applied" });
    const afterLate = await loadAttempt(opened.paymentAttemptPublicId);
    expect(afterLate).toMatchObject({ status: "succeeded", needsReconciliation: true });
    expect(await attemptCounts(row.basketId)).toEqual({ total: 1, succeeded: 1 });

    const listed = await listOrders(quotes.tenantId, quotes.adminSubject, quotes.locationAPublicId);
    const order = listed.body.orders?.find((item) => item.paymentAttemptPublicId === opened.paymentAttemptPublicId);
    expect(order).toMatchObject({ paymentStatus: "succeeded", needsReconciliation: true, exception: "needs_reconciliation" });
    expect(isPaidOrder(order!)).toBe(false);
    expect(isExceptionOrder(order!)).toBe(true);
    expect(listed.body.summary?.paidOrders).toBe(before.body.summary?.paidOrders);
    expect(listed.body.summary?.revenue).toEqual(before.body.summary?.revenue);
    expect(listed.body.summary?.exceptions).toBe((before.body.summary?.exceptions ?? 0) + 1);
  });

  it("keeps split refunds scoped, subtracts only settled amounts and counts each payment once", async () => {
    const branch = quotes.locationBPublicId!;
    const checkout = await startCheckout(quotes, branch);
    const first = await pay(checkout, "legacy_qos", newFake());
    await reconcileLabelledFixturePaymentOutcome(db, {
      tenantId: quotes.tenantId, paymentAttemptPublicId: first.paymentAttemptPublicId, outcome: "succeeded",
    });
    const original = await loadAttempt(first.paymentAttemptPublicId);
    const read = () => listOrders(quotes.tenantId, quotes.adminSubject, branch, { limit: "200" });
    const before = await read();
    const financial = (body: typeof before.body) => body.summary!.financials!.find((row) => row.currency === "AED")!;
    const base = financial(before.body);
    const half = Math.floor(original.amountMinor / 2);
    const pendingId = randomUUID();
    for (const status of ["succeeded", "pending"] as const) {
      await db.insert(storefrontCheckoutPaymentRefunds).values({
        id: status === "pending" ? pendingId : randomUUID(),
        tenantId: quotes.tenantId, paymentAttemptId: original.id,
        publicId: "prf_" + randomUUID().replaceAll("-", "").slice(0, 16),
        processingOwner: original.processingOwner, operationId: randomUUID(),
        requestHash: randomBytes(32).toString("hex"), currency: "AED",
        amountMinor: status === "pending" ? original.amountMinor - half : half,
        status, requestedBySubject: quotes.adminSubject, updatedAt: new Date(),
      });
    }
    const partial = await read();
    expect(partial.body.summary?.attempts).toBe(before.body.summary?.attempts);
    expect(financial(partial.body)).toMatchObject({
      netMinor: base.netMinor - half, partialCount: base.partialCount + 1,
      pendingCount: base.pendingCount + 1, grossMinor: base.grossMinor,
    });
    expect(partial.body.orders?.find((row) => row.paymentAttemptPublicId === first.paymentAttemptPublicId)?.refunds)
      .toMatchObject({ refundedMinor: half, pendingMinor: original.amountMinor - half });
    await db.update(storefrontCheckoutPaymentRefunds).set({ status: "submitted" })
      .where(eq(storefrontCheckoutPaymentRefunds.id, pendingId));
    const submitted = await read();
    expect(financial(submitted.body)).toEqual(financial(partial.body));
    expect(submitted.body.orders?.find((row) => row.paymentAttemptPublicId === first.paymentAttemptPublicId)?.refunds)
      .toMatchObject({ refundedMinor: half, pendingMinor: original.amountMinor - half });
    await db.update(storefrontCheckoutPaymentRefunds).set({ status: "succeeded" })
      .where(eq(storefrontCheckoutPaymentRefunds.id, pendingId));
    const full = await read();
    expect(financial(full.body)).toMatchObject({
      netMinor: base.netMinor - original.amountMinor, fullCount: base.fullCount + 1,
      partialCount: base.partialCount, pendingCount: base.pendingCount,
    });
  });

  it("flags two succeeded attempts for one basket version as a duplicate payment and counts its revenue once", async () => {
    const fake = newFake();
    const checkout = await startCheckout(quotes, quotes.locationBPublicId!);
    const first = await pay(checkout, "legacy_qos", fake);
    await reconcileLabelledFixturePaymentOutcome(db, {
      tenantId: quotes.tenantId,
      paymentAttemptPublicId: first.paymentAttemptPublicId,
      outcome: "succeeded",
    });
    const before = await listOrders(quotes.tenantId, quotes.adminSubject, quotes.locationBPublicId!);
    expect(before.status).toBe(200);

    // Fixture: a second settled attempt for the same obligation, which the
    // checkout guards should never allow, so the screen must surface it.
    const original = await loadAttempt(first.paymentAttemptPublicId);
    const duplicatePublicId = `pay_dup_${randomUUID().slice(0, 8)}`;
    await db.insert(storefrontCheckoutPaymentAttempts).values({
      ...original,
      id: randomUUID(),
      publicId: duplicatePublicId,
      businessPaymentKey: `qos-legacy:${duplicatePublicId}`,
      providerIdempotencyKey: `dup-${randomUUID()}`,
      createdAt: new Date(original.createdAt.getTime() + 1_000),
    });
    expect(await attemptCounts(original.basketId)).toEqual({ total: 2, succeeded: 2 });

    const listed = await listOrders(quotes.tenantId, quotes.adminSubject, quotes.locationBPublicId!);
    const obligation = (listed.body.orders ?? []).filter(
      (order) => paidObligationKey(order) === `${checkout.quote.basketPublicId}:${checkout.quote.basketVersion}`,
    );
    expect(obligation).toHaveLength(2);
    expect(obligation.every((order) => order.exception === "duplicate_payment")).toBe(true);
    expect(obligation.filter(isPaidOrder).map((order) => order.paymentAttemptPublicId)).toEqual([first.paymentAttemptPublicId]);
    expect(obligation.find((order) => order.paymentAttemptPublicId === duplicatePublicId)?.duplicateOfPaymentAttemptPublicId).toBe(
      first.paymentAttemptPublicId,
    );
    expect(listed.body.summary).toMatchObject({
      attempts: (before.body.summary?.attempts ?? 0) + 1,
      paidOrders: before.body.summary?.paidOrders,
      exceptions: (before.body.summary?.exceptions ?? 0) + 2,
      revenue: before.body.summary?.revenue,
    });
  });

  it("reports revenue per currency instead of summing different currencies", async () => {
    const fake = newFake();
    const checkout = await startCheckout(quotes, quotes.locationBPublicId!);
    const created = await pay(checkout, "legacy_qos", fake);
    // Fixture: the only sandbox currency is AED, so relabel one settled attempt.
    await db
      .update(storefrontCheckoutPaymentAttempts)
      .set({ currency: "SAR", amountMinor: 2000 })
      .where(eq(storefrontCheckoutPaymentAttempts.publicId, created.paymentAttemptPublicId));
    await reconcileLabelledFixturePaymentOutcome(db, {
      tenantId: quotes.tenantId,
      paymentAttemptPublicId: created.paymentAttemptPublicId,
      outcome: "succeeded",
    });

    const listed = await listOrders(quotes.tenantId, quotes.adminSubject, "all", { limit: "200" });
    expect(listed.status).toBe(200);
    const orders = listed.body.orders ?? [];
    const expected = new Map<string, number>();
    for (const order of orders.filter(isPaidOrder)) {
      expected.set(order.currency, (expected.get(order.currency) ?? 0) + order.amountMinor);
    }
    expect(expected.get("SAR")).toBe(2000);
    expect(expected.get("AED")).toBeGreaterThan(0);
    expect(listed.body.summary?.revenue).toEqual(
      [...expected.entries()]
        .map(([currency, amountMinor]) => ({ currency, amountMinor }))
        .sort((a, b) => a.currency.localeCompare(b.currency)),
    );
  });

  it("pages orders with a bounded limit and an opaque cursor", async () => {
    const fake = newFake();
    for (let index = 0; index < 3; index += 1) {
      await pay(await startCheckout(quotes), "legacy_qos", fake);
    }

    const full = await listOrders(quotes.tenantId, quotes.adminSubject, "all", { limit: "200" });
    expect(full.status).toBe(200);
    const total = full.body.summary?.attempts ?? 0;
    expect(total).toBeGreaterThanOrEqual(3);
    expect(full.body.orders).toHaveLength(Math.min(total, 200));

    const firstPage = await listOrders(quotes.tenantId, quotes.adminSubject, "all", { limit: "2" });
    expect(firstPage.status).toBe(200);
    expectPrivate(firstPage.headers);
    expect(firstPage.body.orders).toHaveLength(2);
    expect(firstPage.body.summary?.attempts).toBe(total);
    expect(firstPage.body.nextCursor).toEqual(expect.any(String));

    const secondPage = await listOrders(quotes.tenantId, quotes.adminSubject, "all", {
      limit: "2",
      cursor: firstPage.body.nextCursor!,
    });
    expect(secondPage.status).toBe(200);
    const firstIds = firstPage.body.orders!.map((order) => order.paymentAttemptPublicId);
    const secondIds = secondPage.body.orders!.map((order) => order.paymentAttemptPublicId);
    expect(secondIds).toHaveLength(2);
    expect(secondIds.some((id) => firstIds.includes(id))).toBe(false);
    expect([...firstIds, ...secondIds]).toEqual(full.body.orders!.slice(0, 4).map((order) => order.paymentAttemptPublicId));

    const defaultPage = await listOrders(quotes.tenantId, quotes.adminSubject, "all");
    expect(defaultPage.body.orders!.length).toBeLessThanOrEqual(50);
  });

  it("scopes the list to the selected branch and denies other tenant or branch reads without leaking orders", async () => {
    const fake = newFake();
    const hbz = await startCheckout(quotes, quotes.locationAPublicId);
    const hct = await startCheckout(quotes, quotes.locationBPublicId!);
    const azurCheckout = await startCheckout(azur);
    const hbzPay = await pay(hbz, "payments_service", fake);
    const hctPay = await pay(hct, "legacy_qos", fake);
    const azurPay = await pay(azurCheckout, "payments_service", fake);
    await succeedService(quotes, fake, (await loadAttempt(hbzPay.paymentAttemptPublicId)).paymentsPaymentId!);
    await reconcileLabelledFixturePaymentOutcome(db, {
      tenantId: quotes.tenantId,
      paymentAttemptPublicId: hctPay.paymentAttemptPublicId,
      outcome: "succeeded",
    });
    await succeedService(azur, fake, (await loadAttempt(azurPay.paymentAttemptPublicId)).paymentsPaymentId!);

    const hbzOnly = await listOrders(quotes.tenantId, quotes.scopedSubject, quotes.locationAPublicId);
    expect(hbzOnly.status).toBe(200);
    expectPrivate(hbzOnly.headers);
    const hbzIds = hbzOnly.body.orders?.map((order) => order.paymentAttemptPublicId) ?? [];
    expect(hbzIds).toContain(hbzPay.paymentAttemptPublicId);
    expect(hbzIds).not.toContain(hctPay.paymentAttemptPublicId);
    expect(hbzIds).not.toContain(azurPay.paymentAttemptPublicId);
    expect(hbzOnly.body.orders?.every((order) => order.locationPublicId === quotes.locationAPublicId)).toBe(true);

    const forbiddenBranch = await listOrders(quotes.tenantId, quotes.scopedSubject, quotes.locationBPublicId!);
    expect(forbiddenBranch.status).toBe(403);
    expect(forbiddenBranch.body.orders).toBeUndefined();
    expect(JSON.stringify(forbiddenBranch.body)).not.toContain(hctPay.paymentAttemptPublicId);
    expectPrivate(forbiddenBranch.headers);

    // A single-branch user cannot widen the read to all branches.
    const scopedAll = await listOrders(quotes.tenantId, quotes.scopedSubject, "all");
    expect(scopedAll.status).toBe(403);
    expect(scopedAll.body.orders).toBeUndefined();
    expect(JSON.stringify(scopedAll.body)).not.toContain(hctPay.paymentAttemptPublicId);
    expectPrivate(scopedAll.headers);

    // Another tenant's branch, an unknown branch and a hostile value are all 403.
    for (const branch of [azur.locationAPublicId, "loc_does_not_exist", "' OR 1=1 --"]) {
      for (const subject of [quotes.adminSubject, quotes.scopedSubject]) {
        const denied = await listOrders(quotes.tenantId, subject, branch);
        expect(denied.status).toBe(403);
        expect(denied.body.orders).toBeUndefined();
        expect(JSON.stringify(denied.body)).not.toContain(azurPay.paymentAttemptPublicId);
        expect(JSON.stringify(denied.body)).not.toContain(hbzPay.paymentAttemptPublicId);
        expectPrivate(denied.headers);
      }
    }

    const foreignTenant = await listOrders(quotes.tenantId, flowersAdmin, quotes.locationAPublicId);
    expect(foreignTenant.status).toBe(404);
    expect(foreignTenant.body.orders).toBeUndefined();
    expect(JSON.stringify(foreignTenant.body)).not.toContain(hbzPay.paymentAttemptPublicId);
    expectPrivate(foreignTenant.headers);

    const all = await listOrders(quotes.tenantId, quotes.adminSubject, "all", { limit: "200" });
    expect(all.status).toBe(200);
    const ids = new Set(all.body.orders?.map((order) => order.paymentAttemptPublicId));
    expect(ids.has(hbzPay.paymentAttemptPublicId)).toBe(true);
    expect(ids.has(hctPay.paymentAttemptPublicId)).toBe(true);
    expect(ids.has(azurPay.paymentAttemptPublicId)).toBe(false);
  });

  it("aligns workspace section=orders with the staff orders route", async () => {
    const fake = newFake();
    const hbz = await startCheckout(quotes, quotes.locationAPublicId);
    const hct = await startCheckout(quotes, quotes.locationBPublicId!);
    const azurCheckout = await startCheckout(azur);
    const hbzPay = await pay(hbz, "payments_service", fake);
    const hctPay = await pay(hct, "legacy_qos", fake);
    const azurPay = await pay(azurCheckout, "legacy_qos", fake);
    await succeedService(quotes, fake, (await loadAttempt(hbzPay.paymentAttemptPublicId)).paymentsPaymentId!);

    type WorkspaceOrder = { publicId: string; provider: string; status: string };
    const idsOf = (body: OrdersBody) => ((body.orders ?? []) as unknown as WorkspaceOrder[]).map((order) => order.publicId);

    const scoped = await listWorkspaceOrders(quotes.tenantId, quotes.scopedSubject);
    expect(scoped.status).toBe(200);
    expectPrivate(scoped.headers);
    expect(idsOf(scoped.body)).toContain(hbzPay.paymentAttemptPublicId);
    expect(idsOf(scoped.body)).not.toContain(hctPay.paymentAttemptPublicId);
    expect(idsOf(scoped.body)).not.toContain(azurPay.paymentAttemptPublicId);
    const serviceRow = (scoped.body.orders as unknown as WorkspaceOrder[]).find(
      (order) => order.publicId === hbzPay.paymentAttemptPublicId,
    );
    // The provider column is passed through, not derived from the owner.
    expect(serviceRow).toMatchObject({ provider: "stripe", status: "succeeded" });

    const scopedForbidden = await listWorkspaceOrders(quotes.tenantId, quotes.scopedSubject, {
      branch: quotes.locationBPublicId!,
    });
    expect(scopedForbidden.status).toBe(403);
    expect(scopedForbidden.body.orders).toBeUndefined();
    expectPrivate(scopedForbidden.headers);

    const scopedAll = await listWorkspaceOrders(quotes.tenantId, quotes.scopedSubject, { branch: "all" });
    expect(scopedAll.status).toBe(403);
    expect(scopedAll.body.orders).toBeUndefined();

    const adminHct = await listWorkspaceOrders(quotes.tenantId, quotes.adminSubject, { branch: quotes.locationBPublicId! });
    expect(adminHct.status).toBe(200);
    expect(idsOf(adminHct.body)).toContain(hctPay.paymentAttemptPublicId);
    expect(idsOf(adminHct.body)).not.toContain(hbzPay.paymentAttemptPublicId);

    const adminAll = await listWorkspaceOrders(quotes.tenantId, quotes.adminSubject, { branch: "all" });
    expect(adminAll.status).toBe(200);
    expectPrivate(adminAll.headers);
    expect(idsOf(adminAll.body)).toEqual(expect.arrayContaining([hbzPay.paymentAttemptPublicId, hctPay.paymentAttemptPublicId]));
    expect(idsOf(adminAll.body)).not.toContain(azurPay.paymentAttemptPublicId);
    expect(adminAll.body.orders!.length).toBeLessThanOrEqual(50);

    const limited = await listWorkspaceOrders(quotes.tenantId, quotes.adminSubject, { branch: "all", limit: "1" });
    expect(limited.body.orders).toHaveLength(1);

    const foreignTenant = await listWorkspaceOrders(quotes.tenantId, flowersAdmin);
    expect(foreignTenant.status).toBe(404);
    expect(foreignTenant.body.orders).toBeUndefined();
    expectPrivate(foreignTenant.headers);
  });
});
