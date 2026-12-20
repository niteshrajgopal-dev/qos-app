import { randomBytes, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as staffOrdersGET } from "@/app/api/tenants/[tenantId]/staff/orders/route";
import { POST as paymentsWebhookPOST } from "@/app/api/webhooks/payments/route";
import { POST as stripeWebhookPOST } from "@/app/api/webhooks/stripe/checkout/route";
import {
  customerAuthUsers,
  staffIdentities,
  staffLocationScopes,
  staffMemberships,
  storefrontCheckoutPaymentAttempts,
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
import { paidObligationKey, type StaffOrder } from "@/lib/staff/orders";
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

function asJson(response: Response) {
  return response.json() as Promise<{ orders?: StaffOrder[]; error?: string }>;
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

  async function stripeCompleted(input: stripeProvider.StripeCheckoutSessionInput, sessionId: string, eventId?: string) {
    const payload = JSON.stringify({
      id: eventId ?? `evt_${randomUUID()}`,
      type: "checkout.session.completed",
      livemode: false,
      data: {
        object: {
          id: sessionId,
          status: "complete",
          payment_status: "paid",
          livemode: false,
          amount_total: input.quote.totalMinor,
          currency: input.quote.currency.toLowerCase(),
          metadata: { tenant_id: input.tenantId, payment_attempt_public_id: input.paymentAttemptPublicId },
        },
      },
    });
    const secret = process.env.STRIPE_WEBHOOK_SECRET!;
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
    return stripeWebhookPOST(
      new Request("http://localhost/api/webhooks/stripe/checkout", {
        method: "POST",
        body: payload,
        headers: { "stripe-signature": signature },
      }),
    );
  }

  async function listOrders(tenantId: string, subject: string, branch: string) {
    staffMocks.requireStaffIdentity.mockResolvedValue({ subject, email: subject });
    const response = await staffOrdersGET(
      new Request(`http://localhost/api/tenants/${tenantId}/staff/orders?branch=${encodeURIComponent(branch)}`),
      { params: Promise.resolve({ tenantId }) },
    );
    return { status: response.status, headers: response.headers, body: await asJson(response) };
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

    const anonymous = await staffOrdersGET(
      new Request(`http://localhost/api/tenants/${quotes.tenantId}/staff/orders?branch=all`),
      { params: Promise.resolve({ tenantId: quotes.tenantId }) },
    );
    expect(anonymous.status).toBe(401);
    expect(((await anonymous.json()) as { orders?: unknown }).orders).toBeUndefined();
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
        const occurredAt = new Date().toISOString();
        fake.setStatus(row.paymentsPaymentId!, "succeeded");
        const first = await deliverEvent(store.key, {
          paymentId: row.paymentsPaymentId!,
          status: "succeeded",
          occurredAt,
        });
        const duplicate = await deliverEvent(store.key, {
          paymentId: row.paymentsPaymentId!,
          status: "succeeded",
          eventId: first.eventId,
          occurredAt,
        });
        const late = await deliverEvent(store.key, { paymentId: row.paymentsPaymentId!, status: "processing" });
        expect(first.body.outcome).toBe("applied");
        expect(duplicate.body.outcome).toBe("duplicate");
        expect(late.status).toBe(200);
      } else {
        const fixtureEventId = `evt_orders_${randomUUID()}`;
        const first = await reconcileLabelledFixturePaymentOutcome(db, {
          tenantId: store.tenantId,
          paymentAttemptPublicId: id,
          outcome: "succeeded",
          fixtureEventId,
        });
        const replay = await reconcileLabelledFixturePaymentOutcome(db, {
          tenantId: store.tenantId,
          paymentAttemptPublicId: id,
          outcome: "succeeded",
          fixtureEventId,
        });
        expect(first.status).toBe("succeeded");
        expect(replay.status).toBe("succeeded");
      }

      const outcome = await getAuthenticatedPaymentOutcome(
        db,
        checkout.request,
        checkout.context,
        id,
        owner === "payments_service" ? { paymentsClient: paymentsClient(fake) } : {},
      );
      expect(outcome.status).toBe("succeeded");

      const listed = await listOrders(store.tenantId, store.adminSubject, store.locationAPublicId);
      expect(listed.status).toBe(200);
      expect(listed.headers.get("cache-control")).toBe("private, no-store");
      const paid = paidRows(listed.body.orders, checkout.quote.basketPublicId, checkout.quote.basketVersion);
      expect(paid).toHaveLength(1);
      expect(new Set(paid.map(paidObligationKey)).size).toBe(1);
      expect(paid[0]).toMatchObject({
        paymentAttemptPublicId: id,
        processingOwner: owner,
        locationPublicId: store.locationAPublicId,
        amountMinor: checkout.quote.totalMinor,
        currency: "AED",
        channel: "online_store",
        fulfilment: "collection",
      });
      expect(JSON.stringify(listed.body)).not.toContain("QO-10428");
    },
  );

  it("keeps one legacy Stripe fulfilment when the simulated checkout.session.completed event is delivered twice", async () => {
    const fake = newFake();
    const checkout = await startCheckout(quotes);
    const signingSecret = randomBytes(32).toString("hex");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", signingSecret);
    vi.stubEnv("STRIPE_SECRET_KEY", `sk_test_${randomUUID()}`);
    const sessionId = `cs_test_${randomUUID()}`;
    const stripe = vi.spyOn(stripeProvider, "createStripeCheckoutSession").mockResolvedValue(sandboxSession(sessionId));
    const created = await pay(checkout, "legacy_qos", fake);
    const input = stripe.mock.calls[0][0];
    const eventId = `evt_${randomUUID()}`;
    expect((await stripeCompleted(input, sessionId, eventId)).status).toBe(200);
    expect((await stripeCompleted(input, sessionId, eventId)).status).toBe(200);
    await getAuthenticatedPaymentOutcome(db, checkout.request, checkout.context, created.paymentAttemptPublicId);

    const listed = await listOrders(quotes.tenantId, quotes.adminSubject, quotes.locationAPublicId);
    const paid = paidRows(listed.body.orders, checkout.quote.basketPublicId, checkout.quote.basketVersion);
    expect(paid).toHaveLength(1);
    expect(paid[0].processingOwner).toBe("legacy_qos");
    expect(paid[0].paymentAttemptPublicId).toBe(created.paymentAttemptPublicId);
  });

  it("does not mint a paid order when an in-flight attempt expires, and still reports one order after the original owner succeeds through rollback", async () => {
    const fake = newFake();
    const expiredCheckout = await startCheckout(quotes);
    const expiredPay = await pay(expiredCheckout, "legacy_qos", fake);
    await reconcileLabelledFixturePaymentOutcome(db, {
      tenantId: quotes.tenantId,
      paymentAttemptPublicId: expiredPay.paymentAttemptPublicId,
      outcome: "cancelled",
    });

    const live = await startCheckout(quotes);
    const opened = await pay(live, "payments_service", fake);
    expect(opened.processingOwner).toBe("payments_service");
    process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "false";
    const row = await loadAttempt(opened.paymentAttemptPublicId);
    await succeedService(quotes, fake, row.paymentsPaymentId!);

    const listed = await listOrders(quotes.tenantId, quotes.adminSubject, quotes.locationAPublicId);
    expect(paidRows(listed.body.orders, expiredCheckout.quote.basketPublicId, expiredCheckout.quote.basketVersion)).toHaveLength(0);
    const paid = paidRows(listed.body.orders, live.quote.basketPublicId, live.quote.basketVersion);
    expect(paid).toHaveLength(1);
    expect(paid[0].processingOwner).toBe("payments_service");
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
    const hbzIds = hbzOnly.body.orders?.map((order) => order.paymentAttemptPublicId) ?? [];
    expect(hbzIds).toContain(hbzPay.paymentAttemptPublicId);
    expect(hbzIds).not.toContain(hctPay.paymentAttemptPublicId);
    expect(hbzIds).not.toContain(azurPay.paymentAttemptPublicId);
    expect(hbzOnly.body.orders?.every((order) => order.locationPublicId === quotes.locationAPublicId)).toBe(true);

    const forbiddenBranch = await listOrders(quotes.tenantId, quotes.scopedSubject, quotes.locationBPublicId!);
    expect(forbiddenBranch.status).toBe(403);
    expect(forbiddenBranch.body.orders).toBeUndefined();
    expect(JSON.stringify(forbiddenBranch.body)).not.toContain(hctPay.paymentAttemptPublicId);

    const foreignTenant = await listOrders(quotes.tenantId, flowersAdmin, quotes.locationAPublicId);
    expect(foreignTenant.status).toBe(404);
    expect(foreignTenant.body.orders).toBeUndefined();
    expect(JSON.stringify(foreignTenant.body)).not.toContain(hbzPay.paymentAttemptPublicId);

    const all = await listOrders(quotes.tenantId, quotes.adminSubject, "all");
    expect(all.status).toBe(200);
    const ids = new Set(all.body.orders?.map((order) => order.paymentAttemptPublicId));
    expect(ids.has(hbzPay.paymentAttemptPublicId)).toBe(true);
    expect(ids.has(hctPay.paymentAttemptPublicId)).toBe(true);
    expect(ids.has(azurPay.paymentAttemptPublicId)).toBe(false);
  });
});
