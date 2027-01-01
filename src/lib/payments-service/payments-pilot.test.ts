import { randomBytes, randomUUID } from "node:crypto";

import { and, desc, eq, sql } from "drizzle-orm";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as staffAttemptGET } from "@/app/api/tenants/[tenantId]/checkout/payment-attempts/[paymentAttemptPublicId]/route";
import { POST as staffRefundPOST } from "@/app/api/tenants/[tenantId]/checkout/payment-attempts/[paymentAttemptPublicId]/refunds/route";
import { POST as paymentsWebhookPOST } from "@/app/api/webhooks/payments/route";
import { POST as stripeWebhookPOST } from "@/app/api/webhooks/stripe/checkout/route";
import { POST as paymentAttemptsPOST } from "@/app/api/public/checkout/payment-attempts/route";
import { GET as paymentAttemptGET } from "@/app/api/public/checkout/payment-attempts/[paymentAttemptPublicId]/route";
import { GET as paymentObligationsGET } from "@/app/api/public/checkout/payment-obligations/route";
import { GET as latestReturnGET } from "@/app/api/public/checkout/payment-returns/latest/route";
import { GET as providerSessionOutcomeGET } from "@/app/api/public/checkout/provider-sessions/[providerReference]/outcome/route";
import {
  customerAuthSessions,
  customerAuthUsers,
  locations, storefrontDomains, storefrontLocations,
  storefrontPaymentMerchants, storefrontPaymentRoutes, storefrontPaymentSettings,
  staffIdentities,
  staffLocationScopes,
  staffMemberships,
  catalogueMenus,
  storefrontCheckoutPaymentAttempts,
  storefrontCheckoutPaymentOperations,
  storefrontCheckoutPaymentRefunds,
  storefrontCheckoutProviderEvents,
  storefrontCheckoutQuotes,
  storefrontCustomerBasketLines,
  storefrontCustomerBaskets,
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
import {
  getAuthenticatedPaymentOutcome,
  getLatestAuthenticatedPaymentOutcome,
  processVerifiedStripeCheckoutEvent,
  reconcileLabelledFixturePaymentOutcome,
} from "@/lib/checkout/checkout-payment-outcome";
import { issueAuthenticatedCheckoutQuote } from "@/lib/checkout/checkout-quote";
import { requestCheckoutPaymentRefund, type LegacyStripeRefunder } from "@/lib/checkout/payment-refunds";
import * as stripeProvider from "@/lib/checkout/stripe-provider";
import { getCustomerAuth } from "@/lib/customer/auth-server";
import { getCustomerSessionFromRequest } from "@/lib/customer/session";
import { createPaymentsServiceClient, type PaymentsStatus } from "@/lib/payments-service/client";
import type { PaymentsMerchantKey } from "@/lib/payments-service/config";
import { REFUND_REVERSAL_REASON } from "@/lib/payments-service/refund-sync";
import { signPaymentsEvent } from "@/lib/payments-service/event-signature";
import {
  createFakePaymentsService,
  makeTestAccessToken,
  TEST_PAYMENTS_API_CONFIG,
} from "@/lib/payments-service/test-support";
import { defaultStorefrontDraftConfig } from "@/lib/storefront/default-theme";
import { upsertStorefrontDeployment } from "@/lib/storefront/storefront-deployments";
import {
  assignPublishedCollection,
  createStorefront,
  publishStorefrontRelease,
  registerStorefrontDomain,
} from "@/lib/storefront/storefronts";
import { defaultTenantPaymentSettings, findPublicPaymentSettingsLeaks } from "@/lib/payments-settings/contract";
import { migratePilotRoutes } from "@/lib/payments-settings/pilot-import";
import { resolvePublicStorefrontPaymentSettings } from "@/lib/payments-settings/repository";
import { quotesLocationFixtures } from "@/lib/seed/fixtures/quotes-locations";
import { setTenantContext } from "@/lib/tenant/context";
import routeExample from "../../../fixtures/storefront-payments/sandbox-routes.example.json";
import { quotesTenantFixture } from "@/lib/tenant/fixtures";
import { createTenantHierarchy } from "@/lib/tenant/repository";

const staffMocks = vi.hoisted(() => ({ requireStaffIdentity: vi.fn() }));

vi.mock("@/lib/staff/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/staff/auth")>();
  return { ...actual, requireStaffIdentity: staffMocks.requireStaffIdentity };
});

const paymentsMocks = vi.hoisted(() => ({
  fake: null as ReturnType<typeof import("@/lib/payments-service/test-support").createFakePaymentsService> | null,
}));

// Routes build their own Payments client; point it at the in-memory sandbox.
vi.mock("@/lib/payments-service/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/payments-service/client")>();
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    ...actual,
    checkPublication: async (_config: unknown, reference: string, expected: { config_version: number }) =>
      ["quotes-sandbox", "azur-sandbox"].includes(reference) && expected.config_version === 4,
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

const stripeMocks = vi.hoisted(() => ({
  sessions: [] as Array<{ paymentAttemptPublicId: string; returnUrl: string; cancelUrl: string }>,
}));

// Passthrough: records the success and cancel URLs QOS gives Stripe.
vi.mock("@/lib/checkout/stripe-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/checkout/stripe-provider")>();
  return {
    ...actual,
    createStripeCheckoutSession: async (input: Parameters<typeof actual.createStripeCheckoutSession>[0]) => {
      stripeMocks.sessions.push({
        paymentAttemptPublicId: input.paymentAttemptPublicId,
        returnUrl: input.returnUrl,
        cancelUrl: input.cancelUrl,
      });
      return actual.createStripeCheckoutSession(input);
    },
  };
});

const integrationDescribe = hasIntegrationDatabase() ? describe : describe.skip;

const EVENT_KEY = randomBytes(32);
const EVENT_MERCHANT_IDS: Record<PaymentsMerchantKey, string> = {
  quotes: randomUUID(),
  azur: randomUUID(),
};
const RETURN_URLS: Record<PaymentsMerchantKey, string> = {
  quotes: "https://quotes.dev.qosapp.com/checkout/success",
  azur: "https://azur-storefront.test/checkout/success",
};

const PILOT_ENV: Record<string, string> = {
  PAYMENTS_SERVICE_MODE: "sandbox",
  PAYMENTS_SERVICE_BASE_URL: TEST_PAYMENTS_API_CONFIG.baseUrl,
  PAYMENTS_SERVICE_TOKEN_SCOPE: TEST_PAYMENTS_API_CONFIG.tokenScope,
  PAYMENTS_SERVICE_APPLICATION_ID: TEST_PAYMENTS_API_CONFIG.applicationId,
  PAYMENTS_SERVICE_EVENT_SIGNING_SECRET: `whsec_${EVENT_KEY.toString("base64")}`,
  PAYMENTS_QUOTES_MERCHANT_REFERENCE: "quotes-sandbox",
  PAYMENTS_QUOTES_EVENT_MERCHANT_ID: EVENT_MERCHANT_IDS.quotes,
  PAYMENTS_QUOTES_RETURN_URL: RETURN_URLS.quotes,
  PAYMENTS_QUOTES_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancel",
  PAYMENTS_AZUR_MERCHANT_REFERENCE: "azur-sandbox",
  PAYMENTS_AZUR_EVENT_MERCHANT_ID: EVENT_MERCHANT_IDS.azur,
  PAYMENTS_AZUR_RETURN_URL: RETURN_URLS.azur,
  PAYMENTS_AZUR_CANCEL_URL: "https://azur-storefront.test/checkout/cancel",
};
const PILOT_FLAGS = ["PAYMENTS_PILOT_QUOTES_ENABLED", "PAYMENTS_PILOT_AZUR_ENABLED"] as const;

const STORES = {
  quotes: {
    fixture: quotesTenantFixture(),
    storefrontPublicId: "stf_quotes_e748d7fc",
    hostname: "quotes-pilot.dev.qosapp.com",
  },
  azur: {
    fixture: {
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
    },
    storefrontPublicId: "stf_azur_08f83237",
    hostname: "azur-pilot.dev.qosapp.com",
  },
  independent: {
    fixture: {
      ...quotesTenantFixture(),
      tenant: { ...quotesTenantFixture().tenant, publicId: "ten_independent_example", name: "Independent Bakery" },
      organization: { publicId: "org_independent_example", name: "Independent Organization" },
      brand: { publicId: "brd_independent_example", name: "Independent" },
      location: {
        publicId: "loc_independent_main",
        name: "Main",
        slug: "independent-main",
        timezone: "Asia/Dubai",
      },
    },
    storefrontPublicId: "stf_independent_example",
    hostname: "independent-pilot.dev.qosapp.com",
  },
} as const;

type StoreKey = keyof typeof STORES;

type SeededStore = {
  key: StoreKey;
  tenantId: string;
  brandPublicId: string;
  menuPublicId: string;
  storefrontPublicId: string;
  locationPublicId: string;
  productPublicId: string;
  adminSubject: string;
};

function extractSessionCookie(setCookieHeader: string | null) {
  const match = setCookieHeader?.match(/better-auth\.session_token=([^;]+)/);
  return match ? `better-auth.session_token=${match[1]}` : "";
}

let db: Awaited<ReturnType<typeof resetAndMigrate>>["db"];
let sqlClient: Awaited<ReturnType<typeof resetAndMigrate>>["sql"];

integrationDescribe("Payments service pilot checkout (QOS-220/221/222)", () => {
  let quotes: SeededStore;
  let azur: SeededStore;
  let independent: SeededStore;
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

    quotes = await seedStore("quotes");
    azur = await seedStore("azur");
    independent = await seedStore("independent");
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
    for (const flag of PILOT_FLAGS) {
      delete process.env[flag];
    }
  });

  async function seedStore(key: StoreKey): Promise<SeededStore> {
    const store = STORES[key];
    const hierarchy = await createTenantHierarchy(db, store.fixture);
    const adminSubject = `admin.${key}@test`;

    const [identity] = await db
      .insert(staffIdentities)
      .values({ providerSubject: adminSubject, email: adminSubject })
      .returning();
    const [membership] = await db
      .insert(staffMemberships)
      .values({ tenantId: hierarchy.tenant.id, staffIdentityId: identity.id, role: "administrator" })
      .returning();
    await db.insert(staffLocationScopes).values({
      tenantId: hierarchy.tenant.id,
      staffMembershipId: membership.id,
      locationId: hierarchy.location.id,
    });
    const admin = { membershipId: membership.id, role: "administrator" as const, staffIdentityId: identity.id };

    const product = await createDraftProduct(db, hierarchy.tenant.id, admin, {
      internalName: `${key}-flat-white`,
      translations: {
        en: { displayName: "Flat white", description: "Coffee" },
        ar: { displayName: "فلات وايت", description: "قهوة" },
      },
      defaultVariant: { amountMinor: 1800, currency: "AED" },
    });
    const menu = await createDraftMenu(db, hierarchy.tenant.id, admin, {
      internalName: `${key}-menu`,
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
      internalName: `${key} pilot storefront`,
      slug: `${key}-pilot`,
      defaultLocale: "en",
      supportedLocales: ["en", "ar"],
      draftConfig: defaultStorefrontDraftConfig("hospitality"),
      locationPublicIds: [hierarchy.location.publicId],
    });
    await db
      .update(storefronts)
      .set({ publicId: store.storefrontPublicId })
      .where(eq(storefronts.publicId, created.publicId));
    await registerStorefrontDomain(db, hierarchy.tenant.id, store.storefrontPublicId, {
      hostname: store.hostname,
      domainType: "platform_subdomain",
      lifecycleStatus: "active",
      isPrimary: true,
    });
    await assignPublishedCollection(
      db,
      hierarchy.tenant.id,
      store.storefrontPublicId,
      hierarchy.location.publicId,
      menu.publicId,
    );
    await publishStorefrontRelease(db, hierarchy.tenant.id, store.storefrontPublicId, adminSubject);

    return {
      key,
      tenantId: hierarchy.tenant.id,
      brandPublicId: hierarchy.brand.publicId,
      menuPublicId: menu.publicId,
      storefrontPublicId: store.storefrontPublicId,
      locationPublicId: hierarchy.location.publicId,
      productPublicId: product.publicId,
      adminSubject,
    };
  }

  async function startCheckout(store: SeededStore) {
    customerCounter += 1;
    const email = `pilot-${store.key}-${customerCounter}@example.com`;
    const auth = getCustomerAuth();
    await auth.api.signUpEmail({ body: { email, password: "Password123!", name: "Pilot customer" } });
    await db.update(customerAuthUsers).set({ emailVerified: true }).where(eq(customerAuthUsers.email, email));
    const signIn = await auth.api.signInEmail({
      body: { email, password: "Password123!", rememberMe: true },
      asResponse: true,
    });
    const request = new Request("http://localhost/api/public/checkout/payment-attempts", {
      headers: { Cookie: extractSessionCookie(signIn.headers.get("set-cookie")) },
    });
    const context = { storefrontPublicId: store.storefrontPublicId, locationPublicId: store.locationPublicId };
    const empty = await getCustomerAccountBasket(db, request, context);
    const basket = await upsertCustomerAccountBasketLine(db, request, {
      ...context,
      productPublicId: store.productPublicId,
      quantity: 2,
      expectedVersion: empty.version,
    });
    const quote = await issueAuthenticatedCheckoutQuote(db, request, context, {
      expectedBasketVersion: basket.version,
      operationId: `quote_pilot_${customerCounter}`,
    });
    return { store, request, context, quote };
  }

  type Checkout = Awaited<ReturnType<typeof startCheckout>>;

  function newFake(options?: Parameters<typeof createFakePaymentsService>[0]) {
    const fake = createFakePaymentsService(options);
    paymentsMocks.fake = fake;
    return fake;
  }

  /** Payments changes the payment, then emits the signed status event. */
  async function paymentsStatusEvent(destination: PaymentsMerchantKey, paymentId: string, status: PaymentsStatus) {
    paymentsMocks.fake!.setStatus(paymentId, status);
    return deliverEvent(destination, { paymentId, status });
  }

  function paymentsClient(fake: ReturnType<typeof createFakePaymentsService>, roles?: string[]) {
    return createPaymentsServiceClient(TEST_PAYMENTS_API_CONFIG, {
      getToken: async () =>
        makeTestAccessToken(roles ?? ["Payments.Create", "Payments.Read", "Payments.Refund"]),
      fetch: fake.fetch,
    });
  }

  function pay(
    checkout: Checkout,
    operationId: string,
    client?: ReturnType<typeof paymentsClient>,
  ) {
    return createAuthenticatedPaymentAttempt(
      db,
      checkout.request,
      checkout.context,
      {
        operationId,
        quotePublicId: checkout.quote.quotePublicId,
        expectedQuoteVersion: checkout.quote.version,
        returnPath: "/checkout/return",
        cancelPath: "/checkout/cancel",
      },
      client ? { paymentsClient: client } : {},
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

  /** Payments signs every QOS event with the one destination key and posts it to the single inbox. */
  async function deliverEvent(
    merchant: PaymentsMerchantKey,
    fields: {
      paymentId: string;
      status: string;
      eventId?: string;
      occurredAt?: string;
      merchantId?: string;
      applicationId?: string;
    },
    options: { key?: Buffer; timestamp?: number } = {},
  ) {
    const eventId = fields.eventId ?? randomUUID();
    const body = JSON.stringify({
      event_id: eventId,
      event_type: "payment.status_changed",
      event_version: "1",
      application_id: fields.applicationId ?? TEST_PAYMENTS_API_CONFIG.applicationId,
      merchant_id: fields.merchantId ?? EVENT_MERCHANT_IDS[merchant],
      payment_id: fields.paymentId,
      status: fields.status,
      occurred_at: fields.occurredAt ?? new Date().toISOString(),
    });
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const signature = signPaymentsEvent(
      options.key ?? EVENT_KEY,
      eventId,
      timestamp,
      Buffer.from(body),
    );
    const response = await paymentsWebhookPOST(
      new Request("http://localhost/api/webhooks/payments", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": eventId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signature,
        },
        body,
      }),
    );
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
      eventId,
      occurredAt: JSON.parse(body).occurred_at as string,
      timestamp: String(timestamp),
      signature,
      rawBody: body,
    };
  }

  function sandboxSession(id: string): stripeProvider.StripeCheckoutSessionResult {
    return {
      providerMode: "sandbox",
      providerReference: id,
      handoff: {
        kind: "hosted_checkout_url", sessionId: id, isLabelledFixture: false,
        url: `https://checkout.stripe.com/c/pay/${id}`,
      },
    };
  }

  async function startServicePayment(store: SeededStore, fake: ReturnType<typeof createFakePaymentsService>) {
    process.env[store.key === "quotes" ? "PAYMENTS_PILOT_QUOTES_ENABLED" : "PAYMENTS_PILOT_AZUR_ENABLED"] = "true";
    const checkout = await startCheckout(store);
    const operationId = `pay_${randomUUID()}`;
    const response = await pay(checkout, operationId, paymentsClient(fake));
    const row = await loadAttempt(response.paymentAttemptPublicId);
    return { checkout, response, row, operationId };
  }

  it("keeps both stores on legacy QOS checkout while their pilot flags are off", async () => {
    const fake = newFake();

    for (const store of [quotes, azur]) {
      const checkout = await startCheckout(store);
      const response = await pay(checkout, `pay_legacy_${store.key}`, paymentsClient(fake));
      const row = await loadAttempt(response.paymentAttemptPublicId);

      expect(response.processingOwner).toBe("legacy_qos");
      expect(response.providerMode).toBe("fixture");
      expect(row.processingOwner).toBe("legacy_qos");
      expect(row.businessPaymentKey).toBe(`qos-legacy:${row.publicId}`);
      expect(row.paymentsPaymentId).toBeNull();
    }

    expect(fake.requests).toHaveLength(0);
  });

  it("sends a Quotes checkout to Payments with the server-priced AED total, persisting keys before the call and the Payments id before the redirect", async () => {
    let rowSeenByPayments: typeof storefrontCheckoutPaymentAttempts.$inferSelect | undefined;
    const fake = newFake({
      onCreate: async (intent) => {
        const [row] = await db
          .select()
          .from(storefrontCheckoutPaymentAttempts)
          .where(eq(storefrontCheckoutPaymentAttempts.businessPaymentKey, intent.clientReference));
        rowSeenByPayments = row;
      },
    });
    process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "true";
    const checkout = await startCheckout(quotes);

    const response = await pay(checkout, "pay_quotes_pilot", paymentsClient(fake));

    expect(response.processingOwner).toBe("payments_service");
    expect(response.status).toBe("provider_handoff");
    expect(response.providerMode).toBe("sandbox");
    expect(response.handoff.url).toMatch(/^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
    expect(response.totalMinor).toBe(checkout.quote.totalMinor);
    expect(response.currency).toBe("AED");

    const [create] = fake.requests;
    expect(create.body).toEqual({
      merchant_id: "quotes-sandbox",
      amount_minor: String(checkout.quote.totalMinor),
      currency: "AED",
      provider: "stripe",
      client_reference: `qos:ten_quotes_dev:${response.paymentAttemptPublicId}`,
    });
    expect(create.headers["idempotency-key"]).toBe(
      `qos.ten_quotes_dev.${response.paymentAttemptPublicId}.create`,
    );

    expect(rowSeenByPayments).toMatchObject({
      processingOwner: "payments_service",
      paymentsMerchantKey: "quotes",
      paymentsIdempotencyKey: create.headers["idempotency-key"],
      paymentsPaymentId: null,
      providerReference: null,
      status: "pending",
    });

    const [intent] = fake.intents.values();
    const row = await loadAttempt(response.paymentAttemptPublicId);
    expect(row.paymentsPaymentId).toBe(intent.id);
    expect(row.paymentsCorrelatedAt).not.toBeNull();
    expect(row.status).toBe("provider_handoff");
    expect(row.returnUrl).toBe(RETURN_URLS.quotes);

    const azurCheckout = await startCheckout(azur);
    const azurResponse = await pay(azurCheckout, "pay_azur_flag_off", paymentsClient(fake));
    expect(azurResponse.processingOwner).toBe("legacy_qos");
    expect(fake.requests).toHaveLength(1);
  });

  it("returns each café's checkout to its own storefront", async () => {
    const fake = newFake();
    fake.queueCreate("timeout_after_accept", "timeout_after_accept");

    const quotesPayment = await startServicePayment(quotes, fake);
    const azurPayment = await startServicePayment(azur, fake);

    expect(quotesPayment.response.status).toBe("unknown");
    expect(quotesPayment.response.handoff.url).toBe(RETURN_URLS.quotes);
    expect(azurPayment.response.handoff.url).toBe(RETURN_URLS.azur);
    expect(azurPayment.row.paymentsMerchantKey).toBe("azur");
    expect(fake.requests.map((request) => (request.body as { merchant_id: string }).merchant_id)).toEqual([
      "quotes-sandbox",
      "azur-sandbox",
    ]);
  });

  for (const key of ["quotes", "azur"] as const) {
    it(`retires only the confirmed ${key} basket once and keeps its receipt readable`, async () => {
      const fake = newFake();
      const { checkout, row } = await startServicePayment(key === "quotes" ? quotes : azur, fake);
      const read = () => getCustomerAccountBasket(db, checkout.request, checkout.context);
      const before = await read();
      expect(before.itemCount).toBe(2);
      expect((await paymentsStatusEvent(key, row.paymentsPaymentId!, "succeeded")).status).toBe(200);
      const [first, second] = await Promise.all([read(), read()]);
      expect(first).toMatchObject({
        basketPublicId: before.basketPublicId, version: before.version + 1,
        lines: [], itemCount: 0, provisionalSubtotalMinor: 0,
      });
      expect(second).toEqual(first);
      expect(await getAuthenticatedPaymentOutcome(
        db, checkout.request, checkout.context, row.publicId, { paymentsClient: paymentsClient(fake) },
      )).toMatchObject({ status: "succeeded", paymentAttemptPublicId: row.publicId, lines: before.lines.map(() => expect.anything()) });
      await upsertCustomerAccountBasketLine(db, checkout.request, {
        ...checkout.context, productPublicId: checkout.store.productPublicId, quantity: 1,
        expectedVersion: first.version,
      });
      expect(await read()).toMatchObject({ version: first.version + 1, itemCount: 1 });
      expect(fake.intents.size).toBe(1);
    }, 20000);
  }

  it("preserves edits made during handoff when the earlier version succeeds", async () => {
    const { checkout, row } = await startServicePayment(quotes, newFake());
    const edited = await upsertCustomerAccountBasketLine(db, checkout.request, {
      ...checkout.context, productPublicId: quotes.productPublicId, quantity: 3,
      expectedVersion: checkout.quote.basketVersion,
    });
    expect((await paymentsStatusEvent("quotes", row.paymentsPaymentId!, "succeeded")).status).toBe(200);
    expect(await getCustomerAccountBasket(db, checkout.request, checkout.context)).toEqual(edited);
  }, 20000);

  it("does not clear unresolved or unsuccessful baskets", async () => {
    const { checkout, row } = await startServicePayment(azur, newFake());
    for (const status of ["failed", "cancelled", "expired", "succeeded"] as const) {
      await db.update(storefrontCheckoutPaymentAttempts)
        .set({ status, needsReconciliation: status === "succeeded" })
        .where(eq(storefrontCheckoutPaymentAttempts.id, row.id));
      expect(await getCustomerAccountBasket(db, checkout.request, checkout.context))
        .toMatchObject({ version: checkout.quote.basketVersion, itemCount: 2 });
    }
  }, 20000);

  it("applies each signed event exactly once and never regresses a terminal state", async () => {
    const fake = newFake();
    const { checkout, response, row } = await startServicePayment(quotes, fake);
    const paymentId = row.paymentsPaymentId!;

    const succeeded = await paymentsStatusEvent("quotes", paymentId, "succeeded");
    expect(succeeded).toMatchObject({ status: 200, body: { outcome: "applied" } });

    const replay = await paymentsWebhookPOST(
      new Request("http://localhost/api/webhooks/payments", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": succeeded.eventId,
          "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
          "webhook-signature": "v1,invalid",
        },
        body: "{}",
      }),
    );
    expect(replay.status).toBe(401);

    const conflicting = await deliverEvent("quotes", {
      paymentId,
      status: "failed",
      eventId: succeeded.eventId,
    });
    expect(conflicting.status).toBe(409);

    const late = await deliverEvent("quotes", { paymentId, status: "processing" });
    expect(late).toMatchObject({ status: 200, body: { outcome: "applied" } });

    const outcome = await getAuthenticatedPaymentOutcome(
      db,
      checkout.request,
      checkout.context,
      response.paymentAttemptPublicId,
      { paymentsClient: paymentsClient(fake) },
    );
    expect(outcome.status).toBe("succeeded");
    expect(outcome.processingOwner).toBe("payments_service");

    const events = await db
      .select()
      .from(storefrontCheckoutProviderEvents)
      .where(eq(storefrontCheckoutProviderEvents.paymentsPaymentId, paymentId));
    expect(events.map((event) => event.processingStatus)).toEqual(["processed", "processed"]);

    const conflictingTerminal = await paymentsStatusEvent("quotes", paymentId, "failed");
    expect(conflictingTerminal.status).toBe(200);
    const after = await loadAttempt(response.paymentAttemptPublicId);
    expect(after.status).toBe("succeeded");
    expect(after.needsReconciliation).toBe(true);
  });

  it("acknowledges a duplicate delivery without applying it twice", async () => {
    const fake = newFake();
    const { row } = await startServicePayment(quotes, fake);
    const eventId = randomUUID();
    const occurredAt = "2026-12-05T18:00:00.000Z";

    fake.setStatus(row.paymentsPaymentId!, "succeeded");
    const first = await deliverEvent("quotes", { paymentId: row.paymentsPaymentId!, status: "succeeded", eventId, occurredAt });
    const second = await deliverEvent("quotes", { paymentId: row.paymentsPaymentId!, status: "succeeded", eventId, occurredAt });

    expect(first.body.outcome).toBe("applied");
    expect(second).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
    const events = await db
      .select()
      .from(storefrontCheckoutProviderEvents)
      .where(eq(storefrontCheckoutProviderEvents.providerEventId, eventId));
    expect(events).toHaveLength(1);
  });

  // Nitesh Rajgopal's requirement: events carry status only, so QOS reads the
  // payment with its own token and checks amount and AED before fulfilling.
  async function eventRecord(eventId: string) {
    const [event] = await db
      .select()
      .from(storefrontCheckoutProviderEvents)
      .where(eq(storefrontCheckoutProviderEvents.providerEventId, eventId));
    return event;
  }

  function paymentReads(fake: ReturnType<typeof createFakePaymentsService>, paymentId: string) {
    return fake.requests.filter(
      (request) => request.method === "GET" && request.path === `/v1/payment-intents/${paymentId}`,
    );
  }

  it("fulfils a signed event only after an authenticated Payments read matches the amount and AED", async () => {
    const fake = newFake();
    const { checkout, response, row } = await startServicePayment(quotes, fake);
    const paymentId = row.paymentsPaymentId!;

    const event = await paymentsStatusEvent("quotes", paymentId, "succeeded");

    expect(event).toMatchObject({ status: 200, body: { outcome: "applied" } });
    const reads = paymentReads(fake, paymentId);
    expect(reads).toHaveLength(1);
    expect(reads[0].headers.authorization).toMatch(/^Bearer /);
    const after = await loadAttempt(response.paymentAttemptPublicId);
    expect(after).toMatchObject({ status: "succeeded", needsReconciliation: false });
    expect(String(after.amountMinor)).toBe(String(checkout.quote.totalMinor));
    expect(await eventRecord(event.eventId)).toMatchObject({
      processingStatus: "processed",
      paymentAttemptId: row.id,
    });

    const redelivery = await paymentsWebhookPOST(
      new Request("http://localhost/api/webhooks/payments", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": event.eventId,
          "webhook-timestamp": event.timestamp,
          "webhook-signature": event.signature,
        },
        body: event.rawBody,
      }),
    );
    expect(redelivery.status).toBe(200);
    expect(await redelivery.json()).toMatchObject({ outcome: "duplicate" });
    expect(paymentReads(fake, paymentId)).toHaveLength(1);
  });

  for (const mismatch of [
    { name: "amount", fields: { amountMinor: "1" }, reason: "amount_mismatch" },
    { name: "currency", fields: { currency: "USD" }, reason: "currency_mismatch" },
  ] as const) {
    it(`does not fulfil when the Payments read has a different ${mismatch.name}, and records it for reconciliation`, async () => {
      const fake = newFake();
      const { checkout, response, row } = await startServicePayment(quotes, fake);
      const paymentId = row.paymentsPaymentId!;
      fake.setIntentFields(paymentId, mismatch.fields);

      const event = await paymentsStatusEvent("quotes", paymentId, "succeeded");
      const again = await deliverEvent("quotes", {
        paymentId,
        status: "succeeded",
        eventId: event.eventId,
        occurredAt: event.occurredAt,
      });

      expect(event).toMatchObject({ status: 200, body: { outcome: "mismatch" } });
      expect(again).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
      expect(paymentReads(fake, paymentId)).toHaveLength(1);

      const record = await eventRecord(event.eventId);
      expect(record.processingStatus).toBe("rejected");
      expect(record.rejectionReason).toContain(mismatch.reason);
      const attempt = await loadAttempt(response.paymentAttemptPublicId);
      expect(attempt).toMatchObject({ status: "provider_handoff", needsReconciliation: true });

      const outcome = await getAuthenticatedPaymentOutcome(
        db,
        checkout.request,
        checkout.context,
        response.paymentAttemptPublicId,
        { paymentsClient: paymentsClient(fake) },
      );
      expect(outcome.status).toBe("provider_handoff");

      await expect(
        requestCheckoutPaymentRefund(
          db,
          {
            tenantId: quotes.tenantId,
            actorSubject: quotes.adminSubject,
            paymentAttemptPublicId: response.paymentAttemptPublicId,
            body: { operationId: `refund-${mismatch.reason}` },
          },
          { paymentsClient: paymentsClient(fake) },
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect((await loadAttempt(response.paymentAttemptPublicId)).status).toBe("provider_handoff");
    });
  }

  it("asks Payments to redeliver when the payment cannot be read, then applies the event once", async () => {
    const fake = newFake();
    const { response, row } = await startServicePayment(quotes, fake);
    const paymentId = row.paymentsPaymentId!;

    fake.setReadBehaviour("server_error");
    const first = await paymentsStatusEvent("quotes", paymentId, "succeeded");
    expect(first.status).toBe(503);
    expect(await eventRecord(first.eventId)).toMatchObject({ processingStatus: "received" });
    expect((await loadAttempt(response.paymentAttemptPublicId)).status).toBe("provider_handoff");

    fake.setReadBehaviour("ok");
    const retry = await deliverEvent("quotes", {
      paymentId,
      status: "succeeded",
      eventId: first.eventId,
      occurredAt: first.occurredAt,
    });
    const duplicate = await deliverEvent("quotes", {
      paymentId,
      status: "succeeded",
      eventId: first.eventId,
      occurredAt: first.occurredAt,
    });

    expect(retry).toMatchObject({ status: 200, body: { outcome: "applied" } });
    expect(duplicate).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
    expect(await eventRecord(first.eventId)).toMatchObject({ processingStatus: "processed" });
    expect((await loadAttempt(response.paymentAttemptPublicId)).status).toBe("succeeded");
  });

  it("verifies an early event against the Payments read at correlation and does not fulfil a mismatch", async () => {
    let earlyEventId = "";
    const fake = newFake({
      onCreate: async (intent) => {
        intent.status = "succeeded";
        fake.setReadFields(intent.id, { amountMinor: "2" });
        earlyEventId = (await deliverEvent("quotes", { paymentId: intent.id, status: "succeeded" })).eventId;
      },
    });

    const { response, row } = await startServicePayment(quotes, fake);

    const record = await eventRecord(earlyEventId);
    expect(record).toMatchObject({ processingStatus: "rejected", paymentAttemptId: row.id });
    expect(record.rejectionReason).toContain("amount_mismatch");
    expect(row.paymentsPaymentId).not.toBeNull();
    expect(row.status).not.toBe("succeeded");
    expect(row.needsReconciliation).toBe(true);
    expect(response.status).not.toBe("provider_handoff");
  });

  it("does not correlate a lost create whose replay reports a different currency", async () => {
    let earlyEventId = "";
    const fake = newFake({
      onCreate: async (intent) => {
        intent.status = "succeeded";
        intent.currency = "USD";
        earlyEventId = (await deliverEvent("quotes", { paymentId: intent.id, status: "succeeded" })).eventId;
      },
    });
    fake.queueCreate("timeout_after_accept");

    const { checkout, response } = await startServicePayment(quotes, fake);
    await getAuthenticatedPaymentOutcome(
      db,
      checkout.request,
      checkout.context,
      response.paymentAttemptPublicId,
      { paymentsClient: paymentsClient(fake) },
    );

    expect(await eventRecord(earlyEventId)).toMatchObject({ processingStatus: "received" });
    expect(await loadAttempt(response.paymentAttemptPublicId)).toMatchObject({
      paymentsPaymentId: null,
      status: "unknown",
    });
  });

  it("holds an event that arrives before QOS stores the Payments id and applies it on correlation", async () => {
    let earlyDelivery: Awaited<ReturnType<typeof deliverEvent>> | undefined;
    const fake = newFake({
      onCreate: async (intent) => {
        earlyDelivery = await paymentsStatusEvent("quotes", intent.id, "succeeded");
      },
    });

    const { response, row } = await startServicePayment(quotes, fake);

    expect(earlyDelivery?.status).toBe(503);
    expect(response.status).toBe("pending");
    expect(response.handoff.url).toBe(RETURN_URLS.quotes);
    expect(row.status).toBe("succeeded");

    const [event] = await db
      .select()
      .from(storefrontCheckoutProviderEvents)
      .where(eq(storefrontCheckoutProviderEvents.providerEventId, earlyDelivery!.eventId));
    expect(event.paymentAttemptId).toBe(row.id);
    expect(event.processingStatus).toBe("processed");
  });

  it("saves an event that arrives before the Payments ID is linked, answers 503, and applies the redelivery once", async () => {
    const eventId = randomUUID();
    const occurredAt = new Date().toISOString();
    let paymentId = "";
    let early: Awaited<ReturnType<typeof deliverEvent>> | undefined;
    let earlyReceipt: Awaited<ReturnType<typeof eventRecord>> | undefined;
    let attemptBeforeLink: typeof storefrontCheckoutPaymentAttempts.$inferSelect | undefined;
    let readsBeforeLink = -1;
    const redeliver = () => deliverEvent("quotes", { paymentId, status: "succeeded", eventId, occurredAt });

    // 1. Payments has the payment and emits the signed event before QOS has stored the payment ID.
    const fake = newFake({
      onCreate: async (intent) => {
        paymentId = intent.id;
        fake.setStatus(intent.id, "succeeded");
        early = await redeliver();
        earlyReceipt = await eventRecord(eventId);
        [attemptBeforeLink] = await db
          .select()
          .from(storefrontCheckoutPaymentAttempts)
          .where(eq(storefrontCheckoutPaymentAttempts.tenantId, quotes.tenantId))
          .orderBy(desc(storefrontCheckoutPaymentAttempts.createdAt))
          .limit(1);
        readsBeforeLink = paymentReads(fake, intent.id).length;
        fake.setReadBehaviour("timeout");
      },
    });

    const { checkout, response, row } = await startServicePayment(quotes, fake);

    expect(early?.status).toBe(503);
    expect(earlyReceipt).toMatchObject({
      tenantId: quotes.tenantId,
      paymentsPaymentId: paymentId,
      paymentsMerchantKey: "quotes",
      paymentAttemptId: null,
      processingStatus: "received",
      processedAt: null,
    });
    expect(attemptBeforeLink).toMatchObject({ id: row.id, paymentsPaymentId: null, status: "pending" });
    expect(readsBeforeLink).toBe(0);

    // 2. QOS links the payment ID; the verification read it attempts while linking times out.
    expect(row.paymentsPaymentId).toBe(paymentId);
    // The create response already reports succeeded, but a create response never fulfils on its own.
    expect(row).toMatchObject({ status: "pending", reconciledAt: null, lastProviderEventId: null });
    expect(await eventRecord(eventId)).toMatchObject({ paymentAttemptId: row.id, processingStatus: "received" });
    expect(paymentReads(fake, paymentId)).toHaveLength(1);

    // 3. The worker redelivers; the verification GET times out, nothing is applied and QOS answers 503.
    const timedOut = await redeliver();
    expect(timedOut.status).toBe(503);
    expect(paymentReads(fake, paymentId)).toHaveLength(2);
    expect(await eventRecord(eventId)).toMatchObject({ processingStatus: "received", processedAt: null });
    expect(await loadAttempt(response.paymentAttemptPublicId)).toMatchObject({
      status: "pending",
      reconciledAt: null,
      lastProviderEventId: null,
    });

    // 4. With no customer refresh, poll or return page, the next redelivery is verified and applied once.
    fake.setReadBehaviour("ok");
    const applied = await redeliver();
    expect(applied).toMatchObject({ status: 200, body: { received: true, outcome: "applied" } });
    const reads = paymentReads(fake, paymentId);
    expect(reads).toHaveLength(3);
    expect(reads[2].headers.authorization).toMatch(/^Bearer /);
    const settled = await loadAttempt(response.paymentAttemptPublicId);
    const intent = fake.intents.get(row.paymentsIdempotencyKey!)!;
    expect(intent).toMatchObject({
      id: paymentId,
      merchantId: settled.paymentsMerchantReference,
      clientReference: settled.businessPaymentKey,
      amountMinor: String(checkout.quote.totalMinor),
      currency: "AED",
    });
    expect(String(settled.amountMinor)).toBe(String(checkout.quote.totalMinor));
    expect(settled).toMatchObject({
      status: "succeeded",
      paymentsStatus: "succeeded",
      lastProviderEventId: eventId,
      needsReconciliation: false,
    });
    expect(settled.reconciledAt).not.toBeNull();
    const processed = await eventRecord(eventId);
    expect(processed).toMatchObject({ processingStatus: "processed", paymentAttemptId: row.id });

    // 5. One more delivery of the same event succeeds and changes nothing.
    const snapshot = async () => ({
      attempts: await db
        .select()
        .from(storefrontCheckoutPaymentAttempts)
        .where(
          and(
            eq(storefrontCheckoutPaymentAttempts.tenantId, quotes.tenantId),
            eq(storefrontCheckoutPaymentAttempts.quoteId, row.quoteId),
          ),
        ),
      events: await db
        .select()
        .from(storefrontCheckoutProviderEvents)
        .where(eq(storefrontCheckoutProviderEvents.paymentsPaymentId, paymentId)),
      operations: await db
        .select()
        .from(storefrontCheckoutPaymentOperations)
        .where(eq(storefrontCheckoutPaymentOperations.paymentAttemptId, row.id)),
      refunds: await db
        .select()
        .from(storefrontCheckoutPaymentRefunds)
        .where(eq(storefrontCheckoutPaymentRefunds.paymentAttemptId, row.id)),
    });
    const before = await snapshot();
    expect(before.attempts).toHaveLength(1);
    expect(before.events).toHaveLength(1);

    const again = await redeliver();

    expect(again).toMatchObject({ status: 200, body: { received: true, outcome: "duplicate" } });
    expect(await snapshot()).toEqual(before);
    expect(paymentReads(fake, paymentId)).toHaveLength(3);
    expect(fake.intents.size).toBe(1);
  });

  it("resolves refreshes and deep links through QOS while the signed event is still pending", async () => {
    const fake = newFake();
    const { checkout, response, row } = await startServicePayment(quotes, fake);
    const client = paymentsClient(fake);

    fake.setReadBehaviour("server_error");
    const duringOutage = await getLatestAuthenticatedPaymentOutcome(db, checkout.request, checkout.context, {
      paymentsClient: client,
    });
    expect(duringOutage.paymentAttemptPublicId).toBe(response.paymentAttemptPublicId);
    expect(duringOutage.status).toBe("provider_handoff");

    fake.setReadBehaviour("ok");
    fake.setStatus(row.paymentsPaymentId!, "succeeded");
    const refreshed = await getLatestAuthenticatedPaymentOutcome(db, checkout.request, checkout.context, {
      paymentsClient: client,
    });
    expect(refreshed.status).toBe("succeeded");

    const deepLink = await getAuthenticatedPaymentOutcome(
      db,
      checkout.request,
      checkout.context,
      response.paymentAttemptPublicId,
      { paymentsClient: client },
    );
    expect(deepLink.status).toBe("succeeded");

    const late = await paymentsStatusEvent("quotes", row.paymentsPaymentId!, "succeeded");
    expect(late).toMatchObject({ status: 200, body: { outcome: "applied" } });
    expect((await loadAttempt(response.paymentAttemptPublicId)).needsReconciliation).toBe(false);
  });

  it("recovers a lost create response on a deep link by replaying the same idempotency key", async () => {
    const fake = newFake();
    fake.queueCreate("timeout_after_accept");
    const { checkout, response, row } = await startServicePayment(quotes, fake);

    expect(response.status).toBe("unknown");
    expect(response.handoff.url).toBe(RETURN_URLS.quotes);
    expect(row.status).toBe("unknown");
    expect(row.paymentsPaymentId).toBeNull();

    const outcome = await getAuthenticatedPaymentOutcome(
      db,
      checkout.request,
      checkout.context,
      response.paymentAttemptPublicId,
      { paymentsClient: paymentsClient(fake) },
    );

    const [intent] = fake.intents.values();
    const creates = fake.requests.filter((request) => request.path === "/v1/payment-intents");
    expect(creates).toHaveLength(2);
    expect(new Set(creates.map((request) => request.headers["idempotency-key"])).size).toBe(1);
    expect(fake.intents.size).toBe(1);
    const recovered = await loadAttempt(response.paymentAttemptPublicId);
    expect(recovered.paymentsPaymentId).toBe(intent.id);
    expect(recovered.handoffSnapshot).toEqual({ kind: "awaiting_provider_status" });
    expect(outcome.status).toBe("provider_handoff");
  });

  // Nitesh Rajgopal's requirement: only the first successful create response
  // carries the hosted URL; a retry after it is lost keeps the original attempt.
  it("keeps the original attempt when a customer retries after a lost create response, creating neither a second payment nor a second order", async () => {
    const fake = newFake();
    fake.queueCreate("timeout_after_accept");
    const { checkout, response, operationId } = await startServicePayment(quotes, fake);
    expect(response.status).toBe("unknown");

    const retry = await pay(checkout, "pay_customer_retry", paymentsClient(fake));
    const retryAgain = await pay(checkout, "pay_customer_retry", paymentsClient(fake));
    const sameOperation = await pay(checkout, operationId, paymentsClient(fake));

    for (const resumed of [retry, retryAgain, sameOperation]) {
      expect(resumed).toMatchObject({
        paymentAttemptPublicId: response.paymentAttemptPublicId,
        status: "pending",
        processingOwner: "payments_service",
        totalMinor: checkout.quote.totalMinor,
        handoff: { url: RETURN_URLS.quotes, isLabelledFixture: false },
      });
    }

    const [intent] = fake.intents.values();
    expect(fake.intents.size).toBe(1);
    const creates = fake.requests.filter((request) => request.path === "/v1/payment-intents");
    expect(new Set(creates.map((request) => request.headers["idempotency-key"]))).toEqual(
      new Set([`qos.ten_quotes_dev.${response.paymentAttemptPublicId}.create`]),
    );
    expect(new Set(creates.map((request) => (request.body as { client_reference: string }).client_reference)).size).toBe(1);

    const attemptsForQuote = await db
      .select()
      .from(storefrontCheckoutPaymentAttempts)
      .where(eq(storefrontCheckoutPaymentAttempts.businessPaymentKey, `qos:ten_quotes_dev:${response.paymentAttemptPublicId}`));
    const allForQuote = await db
      .select({ id: storefrontCheckoutPaymentAttempts.id, quoteId: storefrontCheckoutPaymentAttempts.quoteId })
      .from(storefrontCheckoutPaymentAttempts)
      .where(eq(storefrontCheckoutPaymentAttempts.quoteId, attemptsForQuote[0]!.quoteId));
    expect(allForQuote).toHaveLength(1);
    expect(attemptsForQuote[0]).toMatchObject({ paymentsPaymentId: intent.id, status: "provider_handoff" });

    await paymentsStatusEvent("quotes", intent.id, "succeeded");
    const afterPayment = await pay(checkout, "pay_retry_after_success", paymentsClient(fake));
    expect(afterPayment).toMatchObject({
      paymentAttemptPublicId: response.paymentAttemptPublicId,
      status: "pending",
      handoff: { url: RETURN_URLS.quotes },
    });
    expect(fake.intents.size).toBe(1);
    expect(
      await db
        .select({ id: storefrontCheckoutPaymentAttempts.id })
        .from(storefrontCheckoutPaymentAttempts)
        .where(eq(storefrontCheckoutPaymentAttempts.quoteId, attemptsForQuote[0]!.quoteId)),
    ).toHaveLength(1);
  });

  it("offers the stored hosted checkout again on a retry when the first response arrived", async () => {
    const fake = newFake();
    const { checkout, response } = await startServicePayment(quotes, fake);

    const retry = await pay(checkout, "pay_retry_with_url", paymentsClient(fake));

    expect(retry.paymentAttemptPublicId).toBe(response.paymentAttemptPublicId);
    expect(retry.status).toBe("provider_handoff");
    expect(retry.handoff.url).toBe(response.handoff.url);
    expect(fake.intents.size).toBe(1);
    expect(fake.requests.filter((request) => request.path === "/v1/payment-intents")).toHaveLength(1);
  });

  it("refuses a pilot payment for a quote a legacy attempt already paid", async () => {
    const fake = newFake();
    const checkout = await startCheckout(quotes);
    const legacy = await pay(checkout, "pay_legacy_first", paymentsClient(fake));
    await db
      .update(storefrontCheckoutPaymentAttempts)
      .set({ providerMode: "sandbox", providerReference: "cs_test_paid_legacy", status: "succeeded" })
      .where(eq(storefrontCheckoutPaymentAttempts.publicId, legacy.paymentAttemptPublicId));

    process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "true";
    await expect(pay(checkout, "pay_pilot_second", paymentsClient(fake))).rejects.toMatchObject({
      statusCode: 409,
      field: "quotePublicId",
    });
    expect(fake.requests).toHaveLength(0);
  });

  it("tells the customer no payment was taken when Payments is disabled or unauthorised, and releases the quote", async () => {
    const fake = newFake();
    fake.queueCreate("payments_not_enabled");
    process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "true";
    const checkout = await startCheckout(quotes);

    await expect(pay(checkout, "pay_gate_closed", paymentsClient(fake))).rejects.toMatchObject({
      statusCode: 503,
      message: expect.stringMatching(/No payment was taken/),
    });
    expect(fake.intents.size).toBe(0);

    const readOnly = newFake();
    await expect(
      pay(checkout, "pay_wrong_role", paymentsClient(readOnly, ["Payments.Read"])),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(readOnly.requests).toHaveLength(0);

    delete process.env.PAYMENTS_PILOT_QUOTES_ENABLED;
    const legacy = await pay(checkout, "pay_after_rollback", paymentsClient(fake));
    expect(legacy.processingOwner).toBe("legacy_qos");
  });

  it("tells the customer no payment was taken when Payments has stopped new checkouts, and releases the quote", async () => {
    const fake = newFake();
    fake.setNewCheckouts("disabled");
    process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "true";
    const checkout = await startCheckout(quotes);

    await expect(pay(checkout, "pay_backstop_on", paymentsClient(fake))).rejects.toMatchObject({
      statusCode: 503,
      message: expect.stringMatching(/No payment was taken/),
    });
    expect(fake.intents.size).toBe(0);
    const [refused] = await db
      .select()
      .from(storefrontCheckoutPaymentAttempts)
      .where(eq(storefrontCheckoutPaymentAttempts.tenantId, quotes.tenantId))
      .orderBy(desc(storefrontCheckoutPaymentAttempts.createdAt))
      .limit(1);
    expect(refused).toMatchObject({
      processingOwner: "payments_service",
      status: "failed",
      handoffSnapshot: { kind: "not_created", reason: "new_checkouts_disabled" },
    });

    fake.setNewCheckouts("enabled");
    const resumed = await pay(checkout, "pay_backstop_off", paymentsClient(fake));
    expect(resumed).toMatchObject({ processingOwner: "payments_service", status: "provider_handoff" });
    expect(fake.intents.size).toBe(1);
  });

  it("keeps a lost-create attempt pending while Payments has stopped new checkouts, then settles it once checkouts resume", async () => {
    const fake = newFake();
    fake.queueCreate("timeout_after_accept");
    const { checkout, response } = await startServicePayment(quotes, fake);
    const [intent] = fake.intents.values();
    fake.setNewCheckouts("disabled");

    const retry = await pay(checkout, "pay_retry_backstop", paymentsClient(fake));
    expect(retry).toMatchObject({
      paymentAttemptPublicId: response.paymentAttemptPublicId,
      status: "pending",
    });
    const outcome = await getAuthenticatedPaymentOutcome(
      db,
      checkout.request,
      checkout.context,
      response.paymentAttemptPublicId,
      { paymentsClient: paymentsClient(fake) },
    );
    expect(outcome.status).toBe("unknown");
    expect(await loadAttempt(response.paymentAttemptPublicId)).toMatchObject({
      status: "unknown",
      paymentsPaymentId: null,
    });
    const early = await paymentsStatusEvent("quotes", intent.id, "succeeded");
    expect(early.status).toBe(503);
    expect(fake.intents.size).toBe(1);

    fake.setNewCheckouts("enabled");
    await getAuthenticatedPaymentOutcome(
      db,
      checkout.request,
      checkout.context,
      response.paymentAttemptPublicId,
      { paymentsClient: paymentsClient(fake) },
    );
    expect(await loadAttempt(response.paymentAttemptPublicId)).toMatchObject({
      status: "succeeded",
      paymentsPaymentId: intent.id,
    });
    expect(await eventRecord(early.eventId)).toMatchObject({ processingStatus: "processed" });
    expect(fake.intents.size).toBe(1);
  });

  it("keeps events, reads, refunds and refund corrections working for open payments while new checkouts are stopped", async () => {
    const fake = newFake();
    const { response, row } = await startServicePayment(quotes, fake);
    const paymentId = row.paymentsPaymentId!;
    fake.setNewCheckouts("disabled");

    expect(await paymentsStatusEvent("quotes", paymentId, "succeeded")).toMatchObject({
      status: 200,
      body: { outcome: "applied" },
    });
    const refund = await refundAs(response.paymentAttemptPublicId, "refund-backstop-001", fake);
    expect(refund).toMatchObject({ status: "submitted", currency: "AED" });
    const providerRefundId = (await loadRefund(refund.refundPublicId)).providerRefundReference!;
    fake.setRefundStatus(providerRefundId, "succeeded");
    await paymentsStatusEvent("quotes", paymentId, "refunded");
    fake.setRefundStatus(providerRefundId, "failed");
    await paymentsStatusEvent("quotes", paymentId, "succeeded");

    expect(await loadRefund(refund.refundPublicId)).toMatchObject({ status: "failed" });
    expect(await loadAttempt(response.paymentAttemptPublicId)).toMatchObject({
      status: "succeeded",
      paymentsStatus: "succeeded",
    });
  });

  it("returns a 503 without contacting Payments when the pilot is on but not configured", async () => {
    const fake = newFake();
    process.env.PAYMENTS_PILOT_AZUR_ENABLED = "true";
    const saved = process.env.PAYMENTS_AZUR_MERCHANT_REFERENCE;
    delete process.env.PAYMENTS_AZUR_MERCHANT_REFERENCE;
    try {
      const checkout = await startCheckout(azur);
      await expect(pay(checkout, "pay_unconfigured", paymentsClient(fake))).rejects.toMatchObject({
        statusCode: 503,
      });
      expect(fake.requests).toHaveLength(0);
    } finally {
      process.env.PAYMENTS_AZUR_MERCHANT_REFERENCE = saved;
    }
  });

  it("keeps existing service payments on Payments for events, status and refunds after the pilot is switched off", async () => {
    const fake = newFake();
    const { response, row } = await startServicePayment(quotes, fake);
    await paymentsStatusEvent("quotes", row.paymentsPaymentId!, "succeeded");

    delete process.env.PAYMENTS_PILOT_QUOTES_ENABLED;
    const newCheckout = await startCheckout(quotes);
    expect((await pay(newCheckout, "pay_after_switch_off", paymentsClient(fake))).processingOwner).toBe(
      "legacy_qos",
    );

    const refundOnce = () =>
      requestCheckoutPaymentRefund(
        db,
        {
          tenantId: quotes.tenantId,
          actorSubject: quotes.adminSubject,
          paymentAttemptPublicId: response.paymentAttemptPublicId,
          body: { operationId: "refund-quotes-001", amountMinor: 1000 },
        },
        { paymentsClient: paymentsClient(fake), legacyStripeRefunder: vi.fn() },
      );

    const first = await refundOnce();
    const second = await refundOnce();

    expect(first).toMatchObject({ processingOwner: "payments_service", amountMinor: 1000, status: "submitted" });
    expect(second).toEqual(first);
    const refundCalls = fake.requests.filter((request) => request.path.endsWith("/refunds"));
    expect(refundCalls).toHaveLength(1);
    expect(refundCalls[0].path).toBe(`/v1/payment-intents/${row.paymentsPaymentId}/refunds`);
    expect(refundCalls[0].headers["idempotency-key"]).toBe(
      `qos.ten_quotes_dev.${first.refundPublicId}.refund`,
    );

    await expect(
      requestCheckoutPaymentRefund(
        db,
        {
          tenantId: quotes.tenantId,
          actorSubject: quotes.adminSubject,
          paymentAttemptPublicId: response.paymentAttemptPublicId,
          body: { operationId: "refund-quotes-001", amountMinor: 900 },
        },
        { paymentsClient: paymentsClient(fake) },
      ),
    ).rejects.toMatchObject({ statusCode: 409, field: "operationId" });

    await expect(
      requestCheckoutPaymentRefund(
        db,
        {
          tenantId: quotes.tenantId,
          actorSubject: quotes.adminSubject,
          paymentAttemptPublicId: response.paymentAttemptPublicId,
          body: { operationId: "refund-quotes-002", amountMinor: row.amountMinor },
        },
        { paymentsClient: paymentsClient(fake) },
      ),
    ).rejects.toMatchObject({ statusCode: 409, field: "amountMinor" });

    fake.setStatus(row.paymentsPaymentId!, "partially_refunded");
    const refunded = await deliverEvent("quotes", {
      paymentId: row.paymentsPaymentId!,
      status: "partially_refunded",
    });
    expect(refunded).toMatchObject({ status: 200, body: { outcome: "applied" } });
    expect((await loadAttempt(response.paymentAttemptPublicId)).paymentsStatus).toBe("partially_refunded");
  });

  async function paidServicePayment(fake: ReturnType<typeof createFakePaymentsService>) {
    const started = await startServicePayment(quotes, fake);
    await paymentsStatusEvent("quotes", started.row.paymentsPaymentId!, "succeeded");
    return started;
  }

  function refundAs(attemptPublicId: string, operationId: string, fake: ReturnType<typeof createFakePaymentsService>, amountMinor?: number) {
    return requestCheckoutPaymentRefund(
      db,
      {
        tenantId: quotes.tenantId,
        actorSubject: quotes.adminSubject,
        paymentAttemptPublicId: attemptPublicId,
        body: { operationId, ...(amountMinor === undefined ? {} : { amountMinor }) },
      },
      { paymentsClient: paymentsClient(fake), legacyStripeRefunder: vi.fn() },
    );
  }

  async function loadRefund(refundPublicId: string) {
    const [refund] = await db
      .select()
      .from(storefrontCheckoutPaymentRefunds)
      .where(eq(storefrontCheckoutPaymentRefunds.publicId, refundPublicId));
    return refund;
  }

  it("refunds an AED payment through Payments with the exact AED minor-unit amount", async () => {
    const fake = newFake();
    const { response, row } = await paidServicePayment(fake);

    const refund = await refundAs(response.paymentAttemptPublicId, "refund-aed-full-001", fake);

    expect(refund).toMatchObject({
      processingOwner: "payments_service",
      amountMinor: row.amountMinor,
      currency: "AED",
      status: "submitted",
    });
    const [call] = fake.requests.filter((request) => request.path.endsWith("/refunds"));
    expect(call.body).toEqual({
      amount_minor: String(row.amountMinor),
      client_reference: `qos:ten_quotes_dev:${refund.refundPublicId}`,
    });
    const stored = await loadRefund(refund.refundPublicId);
    expect(fake.refunds.get(call.headers["idempotency-key"])).toMatchObject({
      id: stored.providerRefundReference,
      currency: "AED",
    });
  });

  it("applies a Payments refund correction from succeeded to failed exactly once and restores the refundable balance once", async () => {
    const fake = newFake();
    const { response, row } = await paidServicePayment(fake);
    const paymentId = row.paymentsPaymentId!;
    const refund = await refundAs(response.paymentAttemptPublicId, "refund-reversal-001", fake);
    const providerRefundId = (await loadRefund(refund.refundPublicId)).providerRefundReference!;

    await expect(refundAs(response.paymentAttemptPublicId, "refund-reversal-002", fake, 1)).rejects.toMatchObject({
      statusCode: 409,
      field: "amountMinor",
    });

    fake.setRefundStatus(providerRefundId, "succeeded");
    expect(await paymentsStatusEvent("quotes", paymentId, "refunded")).toMatchObject({
      status: 200,
      body: { outcome: "applied" },
    });
    expect(await loadRefund(refund.refundPublicId)).toMatchObject({ status: "succeeded", reversedAt: null });
    expect((await loadAttempt(response.paymentAttemptPublicId)).paymentsStatus).toBe("refunded");

    fake.setRefundStatus(providerRefundId, "failed");
    const correction = await paymentsStatusEvent("quotes", paymentId, "succeeded");
    expect(correction).toMatchObject({ status: 200, body: { outcome: "applied" } });
    const reversed = await loadRefund(refund.refundPublicId);
    expect(reversed).toMatchObject({ status: "failed", failureReason: REFUND_REVERSAL_REASON });
    expect(reversed.reversedAt).toBeInstanceOf(Date);
    expect(await loadAttempt(response.paymentAttemptPublicId)).toMatchObject({
      status: "succeeded",
      paymentsStatus: "succeeded",
      needsReconciliation: false,
    });
    expect(await eventRecord(correction.eventId)).toMatchObject({ processingStatus: "processed" });

    const redelivered = await deliverEvent("quotes", {
      paymentId,
      status: "succeeded",
      eventId: correction.eventId,
      occurredAt: correction.occurredAt,
    });
    expect(redelivered).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
    const another = await paymentsStatusEvent("quotes", paymentId, "succeeded");
    expect(another).toMatchObject({ status: 200, body: { outcome: "applied" } });
    expect((await loadRefund(refund.refundPublicId)).reversedAt).toEqual(reversed.reversedAt);

    const replacement = await refundAs(response.paymentAttemptPublicId, "refund-reversal-003", fake);
    expect(replacement).toMatchObject({ amountMinor: row.amountMinor, status: "submitted" });
    await expect(refundAs(response.paymentAttemptPublicId, "refund-reversal-004", fake, 1)).rejects.toMatchObject({
      statusCode: 409,
      field: "amountMinor",
    });
  });

  it("asks Payments to redeliver a refund correction when the refund cannot be read", async () => {
    const fake = newFake();
    const { response, row } = await paidServicePayment(fake);
    const paymentId = row.paymentsPaymentId!;
    const refund = await refundAs(response.paymentAttemptPublicId, "refund-outage-001", fake);
    const providerRefundId = (await loadRefund(refund.refundPublicId)).providerRefundReference!;
    fake.setRefundStatus(providerRefundId, "succeeded");
    await paymentsStatusEvent("quotes", paymentId, "refunded");

    fake.setRefundStatus(providerRefundId, "failed");
    fake.setRefundReadBehaviour("server_error");
    const first = await paymentsStatusEvent("quotes", paymentId, "succeeded");

    expect(first.status).toBe(503);
    expect(await eventRecord(first.eventId)).toMatchObject({ processingStatus: "received" });
    expect(await loadRefund(refund.refundPublicId)).toMatchObject({ status: "succeeded", reversedAt: null });

    fake.setRefundReadBehaviour("ok");
    const retry = await deliverEvent("quotes", {
      paymentId,
      status: "succeeded",
      eventId: first.eventId,
      occurredAt: first.occurredAt,
    });
    expect(retry).toMatchObject({ status: 200, body: { outcome: "applied" } });
    expect(await loadRefund(refund.refundPublicId)).toMatchObject({ status: "failed" });
  });

  it("does not apply a refund status when the Payments refund read does not match the QOS refund", async () => {
    const fake = newFake();
    const { response, row } = await paidServicePayment(fake);
    const refund = await refundAs(response.paymentAttemptPublicId, "refund-mismatch-001", fake);
    const providerRefundId = (await loadRefund(refund.refundPublicId)).providerRefundReference!;
    const stored = [...fake.refunds.values()].find((candidate) => candidate.id === providerRefundId)!;
    stored.status = "failed";
    stored.amountMinor = "1";

    const event = await paymentsStatusEvent("quotes", row.paymentsPaymentId!, "succeeded");

    expect(event).toMatchObject({ status: 200, body: { outcome: "mismatch" } });
    expect(await loadRefund(refund.refundPublicId)).toMatchObject({ status: "submitted", reversedAt: null });
    expect(await loadAttempt(response.paymentAttemptPublicId)).toMatchObject({ needsReconciliation: true });
    expect((await eventRecord(event.eventId)).rejectionReason).toContain("refund_mismatch");
  });

  it("refunds a legacy QOS Stripe payment through QOS even while the pilot is on", async () => {
    const fake = newFake();
    const checkout = await startCheckout(quotes);
    const legacy = await pay(checkout, "pay_legacy_paid", paymentsClient(fake));
    // A QOS-43 sandbox payment: the legacy owner holds the Stripe session.
    await db
      .update(storefrontCheckoutPaymentAttempts)
      .set({ providerMode: "sandbox", providerReference: "cs_test_legacy_quotes", status: "succeeded" })
      .where(eq(storefrontCheckoutPaymentAttempts.publicId, legacy.paymentAttemptPublicId));

    process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "true";
    const legacyStripeRefunder = vi.fn(async () => ({
      kind: "ok" as const,
      value: { reference: "re_test_legacy", status: "submitted" as const },
    }));

    const refund = await requestCheckoutPaymentRefund(
      db,
      {
        tenantId: quotes.tenantId,
        actorSubject: quotes.adminSubject,
        paymentAttemptPublicId: legacy.paymentAttemptPublicId,
        body: { operationId: "refund-legacy-001" },
      },
      { paymentsClient: paymentsClient(fake), legacyStripeRefunder },
    );

    expect(refund).toMatchObject({ processingOwner: "legacy_qos", status: "submitted", amountMinor: checkout.quote.totalMinor });
    expect(legacyStripeRefunder).toHaveBeenCalledWith({
      providerReference: "cs_test_legacy_quotes",
      amountMinor: checkout.quote.totalMinor,
      idempotencyKey: `qos-refund:${quotes.tenantId}:${refund.refundPublicId}`,
    });
    expect(fake.requests).toHaveLength(0);
  });

  it("does not let a Quotes customer retrieve an Azur attempt", async () => {
    const fake = newFake();
    const azurPayment = await startServicePayment(azur, fake);
    const quotesCheckout = await startCheckout(quotes);
    const client = paymentsClient(fake);

    await expect(
      getAuthenticatedPaymentOutcome(
        db,
        quotesCheckout.request,
        quotesCheckout.context,
        azurPayment.response.paymentAttemptPublicId,
        { paymentsClient: client },
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      getAuthenticatedPaymentOutcome(
        db,
        quotesCheckout.request,
        azurPayment.checkout.context,
        azurPayment.response.paymentAttemptPublicId,
        { paymentsClient: client },
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      getAuthenticatedPaymentOutcome(
        db,
        azurPayment.checkout.request,
        quotesCheckout.context,
        azurPayment.response.paymentAttemptPublicId,
        { paymentsClient: client },
      ),
    ).rejects.toMatchObject({ statusCode: 404 });

    const own = await getAuthenticatedPaymentOutcome(
      db,
      azurPayment.checkout.request,
      azurPayment.checkout.context,
      azurPayment.response.paymentAttemptPublicId,
      { paymentsClient: client },
    );
    expect(own.processingOwner).toBe("payments_service");
    expect(fake.requests.filter((request) => request.method === "GET")).toHaveLength(1);
  });

  it("does not let either café's staff read or refund the other café's payment", async () => {
    const fake = newFake();
    const quotesPayment = await startServicePayment(quotes, fake);
    const azurPayment = await startServicePayment(azur, fake);
    await paymentsStatusEvent("quotes", quotesPayment.row.paymentsPaymentId!, "succeeded");
    await paymentsStatusEvent("azur", azurPayment.row.paymentsPaymentId!, "succeeded");

    const staffRequest = (tenantId: string, attempt: string, method: "GET" | "POST") =>
      new Request(`http://localhost/api/tenants/${tenantId}/checkout/payment-attempts/${attempt}${method === "POST" ? "/refunds" : ""}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "POST" ? JSON.stringify({ operationId: `refund-cross-${randomUUID()}` }) : undefined,
      });
    const params = (tenantId: string, paymentAttemptPublicId: string) => ({
      params: Promise.resolve({ tenantId, paymentAttemptPublicId }),
    });

    for (const [actor, other] of [
      [azur, quotesPayment],
      [quotes, azurPayment],
    ] as const) {
      staffMocks.requireStaffIdentity.mockResolvedValue({ subject: actor.adminSubject, email: actor.adminSubject });
      const attemptId = other.response.paymentAttemptPublicId;

      const ownTenantRead = await staffAttemptGET(staffRequest(actor.tenantId, attemptId, "GET"), params(actor.tenantId, attemptId));
      expect(ownTenantRead.status).toBe(404);
      expect(ownTenantRead.headers.get("cache-control")).toBe("private, no-store");
      expect(JSON.stringify(await ownTenantRead.clone().json())).not.toContain(attemptId);
      const ownTenantRefund = await staffRefundPOST(staffRequest(actor.tenantId, attemptId, "POST"), params(actor.tenantId, attemptId));
      expect(ownTenantRefund.status).toBe(404);
      expect(ownTenantRefund.headers.get("cache-control")).toBe("private, no-store");

      const otherTenantId = other.checkout.store.tenantId;
      const foreignRead = await staffAttemptGET(staffRequest(otherTenantId, attemptId, "GET"), params(otherTenantId, attemptId));
      expect(foreignRead.status).toBe(404);
      expect(foreignRead.headers.get("cache-control")).toBe("private, no-store");
      expect((await foreignRead.json()).error).toBe("Business not found.");
      const foreignRefund = await staffRefundPOST(staffRequest(otherTenantId, attemptId, "POST"), params(otherTenantId, attemptId));
      expect(foreignRefund.status).toBe(404);
      expect(foreignRefund.headers.get("cache-control")).toBe("private, no-store");
      expect((await foreignRefund.json()).error).toBe("Business not found.");
    }

    staffMocks.requireStaffIdentity.mockResolvedValue({ subject: quotes.adminSubject, email: quotes.adminSubject });
    const ownAttempt = quotesPayment.response.paymentAttemptPublicId;
    const ownRead = await staffAttemptGET(staffRequest(quotes.tenantId, ownAttempt, "GET"), params(quotes.tenantId, ownAttempt));
    expect(ownRead.status).toBe(200);
    expect(await ownRead.json()).toMatchObject({
      paymentAttempt: { processingOwner: "payments_service", status: "succeeded" },
    });

    expect(fake.requests.filter((request) => request.path.endsWith("/refunds"))).toHaveLength(0);
  });

  async function eventsWithId(eventId: string) {
    return db
      .select()
      .from(storefrontCheckoutProviderEvents)
      .where(eq(storefrontCheckoutProviderEvents.providerEventId, eventId));
  }

  function postSigned(rawBody: string, eventId: string, key: Buffer = EVENT_KEY) {
    const timestamp = Math.floor(Date.now() / 1000);
    return paymentsWebhookPOST(
      new Request("http://localhost/api/webhooks/payments", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": eventId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signPaymentsEvent(key, eventId, timestamp, Buffer.from(rawBody)),
        },
        body: rawBody,
      }),
    );
  }

  for (const storeKey of ["quotes", "azur"] as const) {
    it(`fulfils a ${storeKey === "quotes" ? "Quotes" : "Azur"} event received at the single Payments inbox`, async () => {
      const store = storeKey === "quotes" ? quotes : azur;
      const fake = newFake();
      const { response, row } = await startServicePayment(store, fake);
      const paymentId = row.paymentsPaymentId!;

      const event = await paymentsStatusEvent(storeKey, paymentId, "succeeded");

      expect(event).toMatchObject({ status: 200, body: { outcome: "applied" } });
      const [recorded] = await eventsWithId(event.eventId);
      expect(recorded).toMatchObject({
        tenantId: store.tenantId,
        paymentsMerchantKey: storeKey,
        paymentAttemptId: row.id,
        processingStatus: "processed",
      });
      expect(paymentReads(fake, paymentId)).toHaveLength(1);
      expect(await loadAttempt(response.paymentAttemptPublicId)).toMatchObject({
        status: "succeeded",
        paymentsMerchantKey: storeKey,
      });
    });
  }

  it("refuses an event for a merchant no QOS store is mapped to and fulfils nothing", async () => {
    const fake = newFake();
    const { response, row } = await startServicePayment(azur, fake);
    const paymentId = row.paymentsPaymentId!;
    fake.setStatus(paymentId, "succeeded");

    const unknown = await deliverEvent("azur", { paymentId, status: "succeeded", merchantId: randomUUID() });

    expect(unknown.status).toBe(403);
    expect(await eventsWithId(unknown.eventId)).toHaveLength(0);
    expect(paymentReads(fake, paymentId)).toHaveLength(0);
    expect((await loadAttempt(response.paymentAttemptPublicId)).status).toBe("provider_handoff");

    // Signed for Quotes, so it is looked up only among Quotes attempts and cannot touch Azur's.
    const crossStore = await deliverEvent("quotes", { paymentId, status: "succeeded" });
    expect(crossStore.status).toBe(503);
    const [held] = await eventsWithId(crossStore.eventId);
    expect(held).toMatchObject({ tenantId: quotes.tenantId, paymentAttemptId: null, processingStatus: "received" });
    expect((await loadAttempt(response.paymentAttemptPublicId)).status).toBe("provider_handoff");
    expect(paymentReads(fake, paymentId)).toHaveLength(0);
  });

  it("applies a duplicate delivery only once, including concurrent deliveries of the same event", async () => {
    const fake = newFake();
    const { response, row } = await startServicePayment(azur, fake);
    const paymentId = row.paymentsPaymentId!;
    fake.setStatus(paymentId, "succeeded");
    const eventId = randomUUID();
    const occurredAt = new Date().toISOString();
    const delivery = () => deliverEvent("azur", { paymentId, status: "succeeded", eventId, occurredAt });

    const concurrent = await Promise.all([delivery(), delivery()]);
    const later = await delivery();

    expect(concurrent.map((result) => result.status)).toEqual([200, 200]);
    expect(later).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
    const recorded = await eventsWithId(eventId);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ processingStatus: "processed", paymentAttemptId: row.id });
    expect(await loadAttempt(response.paymentAttemptPublicId)).toMatchObject({
      status: "succeeded",
      lastProviderEventId: eventId,
    });
    expect(paymentReads(fake, paymentId).length).toBeLessThanOrEqual(2);
  });

  it("rejects a bad signature before parsing anything, and a wrong application before reading business fields", async () => {
    const fake = newFake();
    const { response, row } = await startServicePayment(quotes, fake);
    const paymentId = row.paymentsPaymentId!;
    fake.setStatus(paymentId, "succeeded");

    const wrongKey = await deliverEvent("quotes", { paymentId, status: "succeeded" }, { key: randomBytes(32) });
    expect(wrongKey.status).toBe(401);
    expect(await eventsWithId(wrongKey.eventId)).toHaveLength(0);

    const garbageId = randomUUID();
    const unsignedGarbage = await postSigned("not json", garbageId, randomBytes(32));
    expect(unsignedGarbage.status).toBe(401);

    const stale = await deliverEvent(
      "quotes",
      { paymentId, status: "succeeded" },
      { timestamp: Math.floor(Date.now() / 1000) - 301 },
    );
    expect(stale.status).toBe(401);

    const otherApplication = await deliverEvent("quotes", {
      paymentId,
      status: "succeeded",
      applicationId: randomUUID(),
    });
    expect(otherApplication.status).toBe(403);
    expect(await eventsWithId(otherApplication.eventId)).toHaveLength(0);

    // Correctly signed, wrong application and an invalid business body: the application check wins.
    const badBodyId = randomUUID();
    const wrongAppBadBody = await postSigned(
      JSON.stringify({
        event_id: badBodyId,
        event_type: "payment.status_changed",
        event_version: "1",
        application_id: randomUUID(),
        merchant_id: "not-a-merchant",
        payment_id: "not-a-payment",
        status: "bogus",
        occurred_at: "never",
      }),
      badBodyId,
    );
    expect(wrongAppBadBody.status).toBe(403);

    expect(paymentReads(fake, paymentId)).toHaveLength(0);
    expect((await loadAttempt(response.paymentAttemptPublicId)).status).toBe("provider_handoff");

    const own = await deliverEvent("quotes", { paymentId, status: "succeeded" });
    expect(own).toMatchObject({ status: 200, body: { outcome: "applied" } });
  });

  it("acknowledges shared-sandbox Stripe events that carry no QOS metadata without touching QOS attempts", async () => {
    const event = {
      id: "evt_test_payments_service_session",
      type: "checkout.session.completed",
      livemode: false,
      data: { object: { id: "cs_test_payments_service", metadata: {} } },
    } as unknown as Stripe.Event;

    await expect(processVerifiedStripeCheckoutEvent(db, event)).resolves.toEqual({
      ignored: true,
      eventType: "checkout.session.completed",
      reason: "not_qos_owned",
    });

    const partial = {
      ...event,
      id: "evt_test_partial_metadata",
      data: { object: { id: "cs_test_partial", metadata: { tenant_id: quotes.tenantId } } },
    } as unknown as Stripe.Event;
    await expect(processVerifiedStripeCheckoutEvent(db, partial)).rejects.toMatchObject({ statusCode: 400 });
  });

  describe("public storefront checkout contract (QOS-243)", () => {
    interface Json {
      [key: string]: Json;
    }

    const V1_ATTEMPT_KEYS = [
      "contractVersion",
      "currency",
      "handoff",
      "isTest",
      "paymentAttemptPublicId",
      "processingOwner",
      "provider",
      "providerMode",
      "quotePublicId",
      "quoteVersion",
      "status",
      "totalMinor",
    ];
    const V1_HANDOFF_KEYS = ["isLabelledFixture", "kind", "sessionId", "url"];
    const V1_OUTCOME_REQUIRED_KEYS = [
      "contractVersion",
      "currency",
      "discountMinor",
      "fees",
      "isTest",
      "lines",
      "messaging",
      "paymentAttemptPublicId",
      "processingOwner",
      "provider",
      "providerMode",
      "quotePublicId",
      "status",
      "totalMinor",
      "vatMinor",
    ];
    const V1_OUTCOME_OPTIONAL_KEYS = ["diagnostics", "providerReference", "reconciledAt"];
    const V2_KEYS = [
      "contractVersion",
      "currency",
      "isTerminal",
      "isTest",
      "links",
      "messaging",
      "nextAction",
      "paymentAttemptPublicId",
      "polling",
      "processingOwner",
      "providerMode",
      "quotePublicId",
      "quoteVersion",
      "status",
      "totalMinor",
    ];

    function routeRequest(checkout: Checkout, path: string, version: number, init: RequestInit = {}) {
      const url = new URL(`http://localhost${path}`);
      url.searchParams.set("contractVersion", String(version));
      url.searchParams.set("storefrontPublicId", checkout.context.storefrontPublicId);
      url.searchParams.set("locationPublicId", checkout.context.locationPublicId);
      return new Request(url, {
        ...init,
        headers: { Cookie: checkout.request.headers.get("cookie") ?? "", "content-type": "application/json" },
      });
    }

    async function createViaRoute(
      checkout: Checkout,
      version: number,
      options: { operationId?: string; extra?: Record<string, unknown> } = {},
    ) {
      const response = await paymentAttemptsPOST(
        routeRequest(checkout, "/api/public/checkout/payment-attempts", version, {
          method: "POST",
          body: JSON.stringify({
            operationId: options.operationId ?? `pay_route_${randomUUID()}`,
            quotePublicId: checkout.quote.quotePublicId,
            expectedQuoteVersion: checkout.quote.version,
            returnPath: "/checkout/success",
            cancelPath: "/checkout/cancelled",
            ...options.extra,
          }),
        }),
      );
      return { status: response.status, body: (await response.json()) as Json };
    }

    async function statusViaRoute(checkout: Checkout, paymentAttemptPublicId: string, version: number) {
      const response = await paymentAttemptGET(
        routeRequest(checkout, `/api/public/checkout/payment-attempts/${paymentAttemptPublicId}`, version),
        { params: Promise.resolve({ paymentAttemptPublicId }) },
      );
      return { status: response.status, body: (await response.json()) as Json };
    }

    async function latestViaRoute(checkout: Checkout, version: number) {
      const response = await latestReturnGET(
        routeRequest(checkout, "/api/public/checkout/payment-returns/latest", version),
      );
      return { status: response.status, body: (await response.json()) as Json };
    }

    function expectV1Outcome(body: Json) {
      expect(Object.keys(body)).toEqual(["outcome"]);
      const keys = Object.keys(body.outcome);
      expect(keys).toEqual(expect.arrayContaining(V1_OUTCOME_REQUIRED_KEYS));
      expect(keys.filter((key) => !V1_OUTCOME_REQUIRED_KEYS.includes(key))).toEqual(
        keys.filter((key) => V1_OUTCOME_OPTIONAL_KEYS.includes(key)),
      );
      expect(body.outcome.contractVersion).toBe(1);
    }

    it.each([
      ["quotes", "on"],
      ["azur", "on"],
      ["quotes", "off"],
      ["azur", "off"],
    ] as const)("keeps the %s v1 create, status and return shapes unchanged with Payments %s", async (key, flag) => {
      newFake();
      const store = key === "quotes" ? quotes : azur;
      if (flag === "on") {
        process.env[key === "quotes" ? "PAYMENTS_PILOT_QUOTES_ENABLED" : "PAYMENTS_PILOT_AZUR_ENABLED"] = "true";
      }
      const checkout = await startCheckout(store);

      const created = await createViaRoute(checkout, 1);
      expect(created.status).toBe(200);
      expect(Object.keys(created.body)).toEqual(["paymentAttempt"]);
      expect(Object.keys(created.body.paymentAttempt).sort()).toEqual(V1_ATTEMPT_KEYS);
      expect(Object.keys(created.body.paymentAttempt.handoff).sort()).toEqual(V1_HANDOFF_KEYS);
      expect(created.body.paymentAttempt).toMatchObject({
        contractVersion: 1,
        status: "provider_handoff",
        processingOwner: flag === "on" ? "payments_service" : "legacy_qos",
        providerMode: flag === "on" ? "sandbox" : "fixture",
        currency: "AED",
        totalMinor: checkout.quote.totalMinor,
      });

      const attemptId = String(created.body.paymentAttempt.paymentAttemptPublicId);
      const status = await statusViaRoute(checkout, attemptId, 1);
      expect(status.status).toBe(200);
      expectV1Outcome(status.body);

      const latest = await latestViaRoute(checkout, 1);
      expect(latest.status).toBe(200);
      expectV1Outcome(latest.body);
      expect(latest.body.outcome.paymentAttemptPublicId).toBe(attemptId);
    });

    describe("per-store rollback with outstanding payments (QOS-222)", () => {
      const signingSecret = randomBytes(32).toString("hex");
      const stores = [
        ["quotes", "PAYMENTS_PILOT_QUOTES_ENABLED", "azur"],
        ["azur", "PAYMENTS_PILOT_AZUR_ENABLED", "quotes"],
      ] as const;

      beforeEach(() => {
        vi.stubEnv("STRIPE_WEBHOOK_SECRET", signingSecret);
        for (const flag of PILOT_FLAGS) process.env[flag] = "true";
      });

      afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      });

      // Simulate the provider's network boundary. The real webhook verifier,
      // payment routes, tenant transactions and refund dispatch run below.
      function completedSession(input: stripeProvider.StripeCheckoutSessionInput, id: string, expectedStatus = 200) {
        const payload = JSON.stringify({
          id: `evt_${randomUUID()}`, type: "checkout.session.completed", livemode: false,
          data: { object: {
            id, status: "complete", payment_status: "paid", livemode: false,
            amount_total: input.quote.totalMinor, currency: input.quote.currency.toLowerCase(),
            metadata: { tenant_id: input.tenantId, payment_attempt_public_id: input.paymentAttemptPublicId },
          } },
        });
        return async () => {
          const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret });
          const result = await stripeWebhookPOST(new Request("http://localhost/api/webhooks/stripe/checkout", {
            method: "POST", body: payload, headers: { "stripe-signature": signature },
          }));
          expect(result.status).toBe(expectedStatus);
          return result.json();
        };
      }

      async function expectSingleAttempt(row: Awaited<ReturnType<typeof loadAttempt>>) {
        const attempts = await db.select().from(storefrontCheckoutPaymentAttempts)
          .where(eq(storefrontCheckoutPaymentAttempts.quoteId, row.quoteId));
        expect(attempts).toMatchObject([{
          id: row.id, tenantId: row.tenantId, processingOwner: row.processingOwner,
          businessPaymentKey: row.businessPaymentKey, status: "succeeded", needsReconciliation: false,
        }]);
      }

      async function obligationViaRoute(
        checkout: Checkout,
        version = 2,
        change?: (url: URL) => void,
      ) {
        const request = routeRequest(checkout, "/api/public/checkout/payment-obligations", version);
        const url = new URL(request.url);
        url.searchParams.set("basketPublicId", checkout.quote.basketPublicId);
        url.searchParams.set("basketVersion", String(checkout.quote.basketVersion));
        change?.(url);
        const response = await paymentObligationsGET(new Request(url, { headers: request.headers }));
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.get("vary")).toBe("Cookie");
        const body = (await response.json()) as Json;
        if (response.status !== 200) {
          expect(body).not.toHaveProperty("obligation");
          expect(body).not.toHaveProperty("paymentAttemptPublicId");
          expect(body).not.toHaveProperty("quotePublicId");
        }
        return { status: response.status, body };
      }

      async function expireQuote(quote: Checkout["quote"]) {
        await db.update(storefrontCheckoutQuotes)
          .set({ expiresAt: new Date(Date.now() - 60_000) })
          .where(eq(storefrontCheckoutQuotes.publicId, quote.quotePublicId));
      }

      it.each(stores)(
        "reads just the verified %s obligation from none through open to paid without provider I/O",
        async (key, flag) => {
          const fake = newFake();
          const checkout = await startCheckout(key === "quotes" ? quotes : azur);
          const { basketPublicId, basketVersion, quotePublicId } = checkout.quote;
          const basket = { basketPublicId, basketVersion };
          const before = await obligationViaRoute(checkout, 1);
          expect(before).toEqual({ status: 200, body: { obligation: {
            ...basket, contractVersion: 1, state: "none", paymentAttemptPublicId: null, quotePublicId: null,
          } } });
          expect(fake.requests).toHaveLength(0);

          const operationId = randomUUID();
          const result = await createViaRoute(checkout, 2, { operationId });
          const paymentAttemptPublicId = String(result.body.checkout.paymentAttemptPublicId);
          const row = await loadAttempt(paymentAttemptPublicId);
          process.env[flag] = "false";
          const calls = fake.requests.length;
          const ids = { ...basket, paymentAttemptPublicId, quotePublicId };
          expect(await obligationViaRoute(checkout)).toEqual({
            status: 200, body: { obligation: { ...ids, contractVersion: 2, state: "open" } },
          });
          expect(fake.requests).toHaveLength(calls);
          expect(await loadAttempt(paymentAttemptPublicId)).toEqual(row);
          expect(await createViaRoute(checkout, 2, {
            operationId, extra: { returnPath: "/checkout/other" },
          })).toMatchObject({ status: 409, body: { field: "operationId", code: "conflicting_operation" } });

          expect((await paymentsStatusEvent(key, row.paymentsPaymentId!, "succeeded")).status).toBe(200);
          const afterWebhook = fake.requests.length;
          for (const contractVersion of [1, 2]) {
            expect(await obligationViaRoute(checkout, contractVersion)).toEqual({
              status: 200, body: { obligation: { ...ids, contractVersion, state: "paid" } },
            });
          }
          expect(fake.requests).toHaveLength(afterWebhook);
          await expectSingleAttempt(row);
        },
      );

      it("rejects missing or ambiguous assertions and stale basket versions", async () => {
        const checkout = await startCheckout(quotes);
        for (const field of ["storefrontPublicId", "locationPublicId", "basketPublicId", "basketVersion", "contractVersion"]) {
          expect(await obligationViaRoute(checkout, 2, (url) => url.searchParams.delete(field)))
            .toMatchObject({ status: 400, body: { field } });
          expect(await obligationViaRoute(checkout, 2, (url) => url.searchParams.append(field, "1")))
            .toMatchObject({ status: 400, body: { field } });
        }
        for (const version of ["0", "-1", "1.5", "2e0", "9007199254740993"]) {
          expect(await obligationViaRoute(checkout, 2, (url) => url.searchParams.set("basketVersion", version)))
            .toMatchObject({ status: 400, body: { field: "basketVersion" } });
        }
        expect((await obligationViaRoute(checkout, 3)).status).toBe(406);
        const stale = String(checkout.quote.basketVersion + 1);
        expect(await obligationViaRoute(checkout, 2, (url) => url.searchParams.set("basketVersion", stale)))
          .toMatchObject({ status: 409, body: { code: "basket_version_conflict", field: "basketVersion" } });
      });

      it("never substitutes another customer, branch, store or receipt and never provisions a basket", async () => {
        const fake = newFake();
        const { checkout, row } = await startServicePayment(quotes, fake);
        const other = await startCheckout(quotes);
        const calls = fake.requests.length;
        const baskets = () => db.select().from(storefrontCustomerBaskets)
          .where(eq(storefrontCustomerBaskets.customerUserId, row.customerUserId));
        const before = await baskets();
        expect(before).toHaveLength(1);
        expect((await obligationViaRoute({ ...checkout, request: new Request(checkout.request.url) })).status).toBe(401);
        const missing = await obligationViaRoute(checkout, 2, (url) => url.searchParams.set("basketPublicId", "bsk_missing"));
        expect(missing).toEqual({ status: 404, body: { error: "Basket not found.", field: "basketPublicId" } });
        expect(await obligationViaRoute({ ...checkout, request: other.request })).toEqual(missing);
        expect(await obligationViaRoute({ ...checkout, context: {
          storefrontPublicId: azur.storefrontPublicId, locationPublicId: azur.locationPublicId,
        } })).toEqual(missing);
        expect((await obligationViaRoute(checkout, 2, (url) => url.searchParams.set("locationPublicId", azur.locationPublicId))).status)
          .toBe(404);
        vi.stubEnv("QOS_STOREFRONT_PUBLIC_ID", "stf_unavailable");
        expect(await obligationViaRoute(checkout)).toEqual({
          status: 503, body: { error: "Unable to check the payment status." },
        });
        await upsertStorefrontDeployment(db, azur.tenantId, {
          storefrontPublicId: azur.storefrontPublicId,
          environment: "dev",
          region: "uaenorth",
          containerAppName: "ca-qos-dev-storefront-azur",
          lifecycleStatus: "active",
          applicationVersion: "0.12.0",
          publicId: "sfd_azur_dev_uaenorth",
        });
        vi.stubEnv("QOS_STOREFRONT_PUBLIC_ID", azur.storefrontPublicId);
        expect(await obligationViaRoute(checkout)).toMatchObject({ status: 403, body: { field: "storefrontPublicId" } });
        expect(await baskets()).toEqual(before);
        expect(fake.requests).toHaveLength(calls);
      });

      it("rejects an owned basket and operation replay through another storefront of the same tenant", async () => {
        const fake = newFake();
        const checkout = await startCheckout(quotes);
        const operationId = randomUUID();
        const created = await createViaRoute(checkout, 2, { operationId });
        expect(created.status).toBe(200);
        const sibling = await createStorefront(db, quotes.tenantId, {
          brandPublicId: quotes.brandPublicId,
          internalName: "Sibling checkout",
          slug: "sibling-checkout",
          defaultLocale: "en",
          supportedLocales: ["en", "ar"],
          draftConfig: defaultStorefrontDraftConfig("hospitality"),
          locationPublicIds: [quotes.locationPublicId],
        });
        await assignPublishedCollection(db, quotes.tenantId, sibling.publicId, quotes.locationPublicId, quotes.menuPublicId);
        const other = { ...checkout, context: { ...checkout.context, storefrontPublicId: sibling.publicId } };
        expect(await obligationViaRoute(other)).toMatchObject({ status: 403, body: { field: "storefrontPublicId" } });
        expect(await createViaRoute(other, 2, { operationId })).toEqual({
          status: 404, body: { error: "Payment attempt not found.", field: "quotePublicId" },
        });
        expect(await createViaRoute(checkout, 2, { operationId })).toEqual(created);
        expect(fake.intents.size).toBe(1);
      });

      it("keeps a flagged terminal attempt open and releases only confirmed non-payments", async () => {
        const fake = newFake();
        const { checkout, row } = await startServicePayment(azur, fake);
        const calls = fake.requests.length;
        for (const status of ["failed", "expired", "cancelled"] as const) {
          for (const needsReconciliation of [true, false]) {
            await db.update(storefrontCheckoutPaymentAttempts).set({ status, needsReconciliation })
              .where(eq(storefrontCheckoutPaymentAttempts.id, row.id));
            expect(await obligationViaRoute(checkout)).toMatchObject({
              status: 200, body: { obligation: {
                state: needsReconciliation ? "open" : "none",
                paymentAttemptPublicId: needsReconciliation ? row.publicId : null,
              } },
            });
          }
        }
        expect(fake.requests).toHaveLength(calls);
      });

      it("refuses an unpaid stale quote if the basket changes after the read", async () => {
        const fake = newFake();
        const checkout = await startCheckout(azur);
        expect((await obligationViaRoute(checkout)).body.obligation.state).toBe("none");
        await upsertCustomerAccountBasketLine(db, checkout.request, {
          ...checkout.context, productPublicId: azur.productPublicId, quantity: 3,
          expectedVersion: checkout.quote.basketVersion,
        });
        expect(await createViaRoute(checkout, 2)).toMatchObject({
          status: 409, body: { code: "basket_version_conflict", field: "basketVersion" },
        });
        expect(fake.requests).toHaveLength(0);
      });

      it("allows explicit recovery after expiry only while the same version is clear", async () => {
        const fake = newFake();
        const checkout = await startCheckout(quotes);
        await expireQuote(checkout.quote);
        const operationId = randomUUID();
        expect(await createViaRoute(checkout, 1, { operationId })).toEqual({ status: 409, body: {
          code: "quote_expired", field: "quotePublicId", error: "Checkout quote has expired.",
        } });
        expect((await obligationViaRoute(checkout)).body.obligation.state).toBe("none");
        expect(fake.requests).toHaveLength(0);
        const quote = await issueAuthenticatedCheckoutQuote(db, checkout.request, checkout.context, {
          expectedBasketVersion: checkout.quote.basketVersion, operationId: randomUUID(),
        });
        const created = await createViaRoute({ ...checkout, quote }, 2, { operationId });
        expect(created.status).toBe(200);
        expect(await createViaRoute(checkout, 1)).toEqual({ status: 409, body: {
          code: "payment_open", field: "quotePublicId",
          error: "A payment for this basket is still being confirmed. Check its status before trying again.",
          quotePublicId: quote.quotePublicId, paymentAttemptPublicId: created.body.checkout.paymentAttemptPublicId,
        } });
        expect(fake.intents.size).toBe(1);
      });

      it.each(stores)(
        "drains both owners during %s rollback, isolates the other store and refunds each payment once",
        async (key, flag, otherKey) => {
          const store = key === "quotes" ? quotes : azur;
          const other = key === "quotes" ? azur : quotes;
          const fake = newFake();
          const sessionId = `cs_test_${randomUUID()}`;
          const stripe = vi.spyOn(stripeProvider, "createStripeCheckoutSession")
            .mockResolvedValueOnce(sandboxSession(sessionId));

          // A pre-pilot legacy checkout remains open when a new Payments checkout begins.
          process.env[flag] = "false";
          const legacy = await startCheckout(store);
          const legacyOp = { operationId: randomUUID() };
          const original = await createViaRoute(legacy, 2, legacyOp);
          const legacyRow = await loadAttempt(String(original.body.checkout.paymentAttemptPublicId));
          expect(legacyRow).toMatchObject({ processingOwner: "legacy_qos", status: "provider_handoff" });
          const completeLegacy = completedSession(stripe.mock.calls[0][0], sessionId);
          expect((await obligationViaRoute(legacy)).body.obligation).toMatchObject({
            state: "open", paymentAttemptPublicId: legacyRow.publicId, quotePublicId: legacy.quote.quotePublicId,
          });

          process.env[flag] = "true";
          expect(await createViaRoute(legacy, 2, legacyOp)).toEqual(original);
          expect((await createViaRoute(legacy, 2)).status).toBe(409);
          const service = await startCheckout(store);
          const operation = { operationId: randomUUID() };
          const opened = await createViaRoute(service, 2, operation);
          const row = await loadAttempt(String(opened.body.checkout.paymentAttemptPublicId));
          expect(row).toMatchObject({
            processingOwner: "payments_service", paymentsMerchantKey: key, paymentsStatus: "pending",
          });
          const paymentId = row.paymentsPaymentId!;

          process.env[flag] = "false";
          expect(await createViaRoute(service, 2, operation)).toEqual(opened);
          expect((await createViaRoute(service, 2)).body.checkout).toEqual(opened.body.checkout);
          expect(await createViaRoute(legacy, 2, legacyOp)).toEqual(original);
          expect(stripe).toHaveBeenCalledTimes(1);
          expect(fake.intents.size).toBe(1);

          // Only fresh obligations use the changed route. The other merchant can settle.
          const fresh = await createViaRoute(await startCheckout(store), 2);
          expect(fresh.body.checkout.processingOwner).toBe("legacy_qos");
          const control = await startCheckout(other);
          const created = await createViaRoute(control, 2);
          const controlRow = await loadAttempt(String(created.body.checkout.paymentAttemptPublicId));
          expect(controlRow).toMatchObject({ processingOwner: "payments_service", paymentsMerchantKey: otherKey });
          expect((await paymentsStatusEvent(otherKey, controlRow.paymentsPaymentId!, "succeeded")).status).toBe(200);
          expect((await latestViaRoute(control, 2)).body.checkout.status).toBe("succeeded");

          // Payment verification is unavailable. The signed receipt must stay retryable.
          const event = { paymentId, status: "succeeded", eventId: randomUUID(), occurredAt: new Date().toISOString() };
          fake.setStatus(paymentId, "succeeded");
          fake.setReadBehaviour("timeout");
          expect((await deliverEvent(key, event)).status).toBe(503);
          expect(await eventRecord(event.eventId)).toMatchObject({ processingStatus: "received" });
          expect((await statusViaRoute(service, row.publicId, 2)).body.checkout).toMatchObject({
            paymentAttemptPublicId: row.publicId, processingOwner: "payments_service", isTerminal: false,
          });
          expect((await createViaRoute(service, 2)).body.checkout.paymentAttemptPublicId).toBe(row.publicId);

          fake.setReadBehaviour("ok");
          const [settled, direct] = await Promise.all([deliverEvent(key, event), completeLegacy()]);
          expect(settled).toMatchObject({ status: 200, body: { outcome: "applied" } });
          expect(direct).toMatchObject({ duplicate: false, status: "succeeded" });
          expect((await deliverEvent(key, event)).body.outcome).toBe("duplicate");
          expect(await completeLegacy()).toMatchObject({ duplicate: true });
          expect(await eventsWithId(event.eventId)).toMatchObject([{ paymentAttemptId: row.id, processingStatus: "processed" }]);
          for (const [checkout, attempt] of [[service, row], [legacy, legacyRow]] as const) {
            expect((await latestViaRoute(checkout, 2)).body.checkout).toMatchObject({
              paymentAttemptPublicId: attempt.publicId, processingOwner: attempt.processingOwner, status: "succeeded",
            });
          }
          // A new operation ID must not reopen a paid quote after rollback.
          expect((await obligationViaRoute(legacy, 1)).body.obligation).toMatchObject({
            state: "paid", paymentAttemptPublicId: legacyRow.publicId,
          });
          expect(await createViaRoute(legacy, 2)).toMatchObject({ status: 409, body: {
            field: "quotePublicId", code: "already_paid", paymentAttemptPublicId: legacyRow.publicId,
          } });
          expect((await createViaRoute(service, 2)).body.checkout).toMatchObject({
            paymentAttemptPublicId: row.publicId, nextAction: { type: "poll" },
          });

          const legacyStripeRefunder = vi.fn(async () => ({
            kind: "ok" as const, value: { reference: "re_test_rollback", status: "succeeded" as const },
          }));
          async function refundTwice(attempt: typeof row) {
            const body = { operationId: randomUUID() };
            const request = () => requestCheckoutPaymentRefund(db, {
              tenantId: store.tenantId, actorSubject: store.adminSubject, paymentAttemptPublicId: attempt.publicId, body,
            }, { paymentsClient: paymentsClient(fake), legacyStripeRefunder });
            const refund = await request();
            expect(refund).toMatchObject({ processingOwner: attempt.processingOwner, amountMinor: attempt.amountMinor });
            expect(await request()).toEqual(refund);
            const refunds = await db.select().from(storefrontCheckoutPaymentRefunds)
              .where(eq(storefrontCheckoutPaymentRefunds.paymentAttemptId, attempt.id));
            expect(refunds).toHaveLength(1);
            return refunds[0];
          }

          const refund = await refundTwice(row);
          expect(legacyStripeRefunder).not.toHaveBeenCalled();
          fake.setRefundStatus(refund.providerRefundReference!, "succeeded");
          expect((await paymentsStatusEvent(key, paymentId, "refunded")).status).toBe(200);
          expect((await loadRefund(refund.publicId)).status).toBe("succeeded");
          process.env[flag] = "true";
          expect((await refundTwice(legacyRow)).status).toBe("succeeded");
          expect(legacyStripeRefunder).toHaveBeenCalledTimes(1);
          expect(legacyStripeRefunder).toHaveBeenCalledWith(expect.objectContaining({
            providerReference: sessionId, amountMinor: legacyRow.amountMinor,
          }));
          expect(fake.requests.filter((request) => request.path.endsWith("/refunds"))).toMatchObject([
            { path: `/v1/payment-intents/${paymentId}/refunds`, body: { amount_minor: String(row.amountMinor) } },
          ]);
          expect(fake.refunds.size).toBe(1);
          expect(stripe).toHaveBeenCalledTimes(2);
          expect(fake.intents.size).toBe(2);
          for (const attempt of [legacyRow, row, controlRow]) await expectSingleAttempt(attempt);
        },
        20_000,
      );

      it("returns the in-flight Payments refund during rollback and keeps uncertain funds reserved", async () => {
        const fake = newFake();
        const { row } = await paidServicePayment(fake);
        const client = paymentsClient(fake);
        const operationId = randomUUID();
        const refund = () => requestCheckoutPaymentRefund(db, {
          tenantId: quotes.tenantId, actorSubject: quotes.adminSubject, paymentAttemptPublicId: row.publicId,
          body: { operationId },
        }, { paymentsClient: client });
        const submit = vi.spyOn(client, "createRefund")
          .mockImplementationOnce(async () => {
            process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "false";
            expect((await refund()).status).toBe("pending");
            return { kind: "unknown", reason: "timeout" };
          })
          .mockResolvedValueOnce({ kind: "rejected", reason: "unavailable" });

        const first = await refund();
        expect(first.status).toBe("unknown");
        expect(submit).toHaveBeenCalledTimes(1);
        // A rejected retry cannot prove that the earlier request failed.
        expect(await refund()).toEqual(first);
        await expect(refundAs(row.publicId, randomUUID(), fake)).rejects.toMatchObject({ statusCode: 409 });
        expect(await refund()).toMatchObject({ refundPublicId: first.refundPublicId, status: "submitted" });
        expect(new Set(submit.mock.calls.map(([request]) => request.idempotencyKey)).size).toBe(1);
        expect(fake.refunds.size).toBe(1);
      });

      it("reserves a previously rejected refund again before another operation can spend its balance", async () => {
        const fake = newFake();
        const { row } = await paidServicePayment(fake);
        const client = paymentsClient(fake);
        const submit = client.createRefund.bind(client);
        const operationId = randomUUID();
        const refund = () => requestCheckoutPaymentRefund(db, {
          tenantId: quotes.tenantId, actorSubject: quotes.adminSubject, paymentAttemptPublicId: row.publicId,
          body: { operationId },
        }, { paymentsClient: client });
        vi.spyOn(client, "createRefund")
          .mockResolvedValueOnce({ kind: "rejected", reason: "unavailable" })
          .mockImplementationOnce(async (request) => {
            await expect(refundAs(row.publicId, randomUUID(), fake)).rejects.toMatchObject({ statusCode: 409 });
            return submit(request);
          });

        const first = await refund();
        expect(first.status).toBe("not_submitted");
        process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "false";
        expect(await refund()).toMatchObject({ refundPublicId: first.refundPublicId, status: "submitted" });
        expect(fake.refunds.size).toBe(1);
      });

      it("recovers a stalled legacy refund once and ignores a late timeout from the first request", async () => {
        const fake = newFake();
        const checkout = await startCheckout(azur);
        process.env.PAYMENTS_PILOT_AZUR_ENABLED = "false";
        const sessionId = `cs_test_${randomUUID()}`;
        const stripe = vi.spyOn(stripeProvider, "createStripeCheckoutSession").mockResolvedValue(sandboxSession(sessionId));
        const opened = await createViaRoute(checkout, 2);
        await completedSession(stripe.mock.calls[0][0], sessionId)();
        process.env.PAYMENTS_PILOT_AZUR_ENABLED = "true";
        const operationId = randomUUID();
        const refunder = vi.fn<LegacyStripeRefunder>();
        const refund = () => requestCheckoutPaymentRefund(db, {
          tenantId: azur.tenantId, actorSubject: azur.adminSubject,
          paymentAttemptPublicId: String(opened.body.checkout.paymentAttemptPublicId), body: { operationId },
        }, { paymentsClient: paymentsClient(fake), legacyStripeRefunder: refunder });
        refunder.mockImplementationOnce(async () => {
          const overlap = await refund();
          expect(overlap.status).toBe("pending");
          expect(refunder).toHaveBeenCalledTimes(1);
          // Simulate an interrupted submission without waiting for the retry window.
          await db.update(storefrontCheckoutPaymentRefunds).set({ updatedAt: new Date(Date.now() - 300_000) })
            .where(eq(storefrontCheckoutPaymentRefunds.publicId, overlap.refundPublicId));
          expect(await refund()).toMatchObject({ refundPublicId: overlap.refundPublicId, status: "succeeded" });
          return { kind: "unknown", reason: "timeout" };
        }).mockResolvedValue({ kind: "ok", value: { reference: "re_test_retry", status: "succeeded" } });

        const result = await refund();
        expect(result).toMatchObject({ status: "succeeded", processingOwner: "legacy_qos" });
        expect(await refund()).toEqual(result);
        expect(refunder).toHaveBeenCalledTimes(2);
        expect(refunder.mock.calls[0]).toEqual(refunder.mock.calls[1]);
        expect(fake.requests).toHaveLength(0);
      });

      it.each(["before timeout", "after timeout", "before handoff"] as const)(
        "keeps a signed legacy completion refundable when it arrives %s",
        async (timing) => {
          const fake = newFake();
          const checkout = await startCheckout(quotes);
          process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "false";
          const sessionId = `cs_test_${randomUUID()}`;
          // An actual provider-mode attempt, with all network calls intercepted.
          vi.stubEnv("STRIPE_SECRET_KEY", `sk_test_${randomUUID()}`);
          const stripe = vi.spyOn(stripeProvider, "createStripeCheckoutSession").mockImplementation(async (input) => {
            process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "true";
            if (timing !== "after timeout") await completedSession(input, sessionId)();
            if (timing === "before handoff") return sandboxSession(sessionId);
            throw new Error("Connection closed after provider acceptance");
          });
          const created = await createViaRoute(checkout, 2);
          const id = String(created.body.checkout.paymentAttemptPublicId);
          vi.stubEnv("STRIPE_SECRET_KEY", undefined);
          expect(created.body.checkout.nextAction.type).toBe("poll");
          if (timing === "after timeout") {
            expect((await loadAttempt(id)).status).toBe("unknown");
            const input = stripe.mock.calls[0][0];
            const badAmount = { ...input, quote: { ...input.quote, totalMinor: input.quote.totalMinor + 1 } };
            expect(await completedSession(badAmount, sessionId, 400)()).toMatchObject({ error: "Checkout session amount mismatch." });
            expect((await loadAttempt(id)).providerReference).toBeNull();
            expect((await createViaRoute(checkout, 2)).status).toBe(409);
            expect(await completedSession(stripe.mock.calls[0][0], sessionId)()).toMatchObject({ status: "succeeded" });
          }

          const row = await loadAttempt(id);
          expect(row).toMatchObject({ status: "succeeded", processingOwner: "legacy_qos", providerReference: sessionId });
          const outcome = await providerSessionOutcomeGET(
            routeRequest(checkout, `/api/public/checkout/provider-sessions/${sessionId}/outcome`, 1),
            { params: Promise.resolve({ providerReference: sessionId }) },
          );
          expect(await outcome.json()).toMatchObject({ outcome: { paymentAttemptPublicId: id, status: "succeeded" } });
          const refunder = vi.fn(async () => ({
            kind: "ok" as const, value: { reference: "re_test_recovered", status: "succeeded" as const },
          }));
          const refund = await requestCheckoutPaymentRefund(db, {
            tenantId: quotes.tenantId, actorSubject: quotes.adminSubject, paymentAttemptPublicId: id,
            body: { operationId: randomUUID() },
          }, { paymentsClient: paymentsClient(fake), legacyStripeRefunder: refunder });
          expect(refund.status).toBe("succeeded");
          expect(refunder).toHaveBeenCalledWith(expect.objectContaining({ providerReference: sessionId }));
          expect(stripe).toHaveBeenCalledTimes(1);
          expect(fake.requests).toHaveLength(0);
        },
      );

      it("keeps a confirmed Payments result when a slower create times out after rollback and recovery", async () => {
        const checkout = await startCheckout(azur);
        let verified: Awaited<ReturnType<typeof deliverEvent>> | undefined;
        let beforeTimeout: string | undefined;
        const fake = newFake({
          onCreate: async (intent) => {
            process.env.PAYMENTS_PILOT_AZUR_ENABLED = "false";
            // A return replays the still in-flight request with its original key.
            const replay = await latestViaRoute(checkout, 2);
            verified = await paymentsStatusEvent("azur", intent.id, "succeeded");
            beforeTimeout = (await loadAttempt(String(replay.body.checkout.paymentAttemptPublicId))).status;
          },
        });
        fake.queueCreate("timeout_after_accept");
        const created = await createViaRoute(checkout, 2);
        expect(verified).toMatchObject({ status: 200, body: { outcome: "applied" } });
        expect(beforeTimeout).toBe("succeeded");
        const row = await loadAttempt(String(created.body.checkout.paymentAttemptPublicId));
        await expectSingleAttempt(row);
        expect(fake.intents.size).toBe(1);
        const creates = fake.requests.filter((r) => r.path === "/v1/payment-intents");
        expect(creates.map((r) => r.headers["idempotency-key"])).toEqual([row.paymentsIdempotencyKey, row.paymentsIdempotencyKey]);
      });

      it.each(stores)(
        "blocks a replacement quote for the same unresolved %s basket across rollback",
        async (key, flag) => {
          const store = key === "quotes" ? quotes : azur;
          const fake = newFake();
          fake.queueCreate("timeout_after_accept");
          const checkout = await startCheckout(store);
          const created = await createViaRoute(checkout, 2);
          const id = String(created.body.checkout.paymentAttemptPublicId);
          const row = await loadAttempt(id);
          expect(row).toMatchObject({ status: "unknown", paymentsPaymentId: null });
          process.env[flag] = "false";
          const replacement = {
            ...checkout,
            quote: await issueAuthenticatedCheckoutQuote(db, checkout.request, checkout.context, {
              expectedBasketVersion: checkout.quote.basketVersion, operationId: randomUUID(),
            }),
          };
          expect(replacement.quote.quotePublicId).not.toBe(checkout.quote.quotePublicId);
          const priorSessions = stripeMocks.sessions.length;
          expect((await obligationViaRoute(replacement)).body.obligation).toMatchObject({
            state: "open", paymentAttemptPublicId: id, quotePublicId: checkout.quote.quotePublicId,
          });
          expect(await createViaRoute(replacement, 2)).toMatchObject({ status: 409, body: {
            field: "quotePublicId", code: "payment_open", paymentAttemptPublicId: id,
          } });
          expect(stripeMocks.sessions).toHaveLength(priorSessions);

          // The original service attempt can still reconcile without a callback.
          const [intent] = fake.intents.values();
          fake.setStatus(intent.id, "canceled");
          expect((await statusViaRoute(checkout, id, 2)).body.checkout).toMatchObject({
            processingOwner: "payments_service", paymentAttemptPublicId: id, status: "cancelled",
          });
          expect(fake.intents.size).toBe(1);
          expect((await obligationViaRoute(replacement)).body.obligation.state).toBe("none");
          expect((await createViaRoute(replacement, 2)).body.checkout.processingOwner).toBe("legacy_qos");
          expect(stripeMocks.sessions).toHaveLength(priorSessions + 1);
        },
      );

      async function editAndRequote(checkout: Checkout): Promise<Checkout> {
        const basket = await upsertCustomerAccountBasketLine(db, checkout.request, {
          ...checkout.context, productPublicId: checkout.store.productPublicId, quantity: 1,
          expectedVersion: checkout.quote.basketVersion,
        });
        const quote = await issueAuthenticatedCheckoutQuote(db, checkout.request, checkout.context, {
          operationId: randomUUID(), expectedBasketVersion: basket.version,
        });
        return { ...checkout, quote };
      }

      it.each(stores)("QOS-252 fences the edited %s basket while the first create is in flight", async (key, flag) => {
        const checkout = await startCheckout(key === "quotes" ? quotes : azur);
        const operationId = randomUUID();
        let edited: Checkout | undefined;
        let during: Awaited<ReturnType<typeof obligationViaRoute>> | undefined;
        let competing: Awaited<ReturnType<typeof createViaRoute>> | undefined;
        const sessions = stripeMocks.sessions.length;
        const fake = newFake({
          onCreate: async () => {
            // Provider accepted the request. QOS has not received its response yet.
            edited = await editAndRequote(checkout);
            during = await obligationViaRoute(edited, 1);
            process.env[flag] = "false";
            competing = await createViaRoute(edited, 2);
          },
        });
        const first = await createViaRoute(checkout, 2, { operationId });
        expect(edited).toBeDefined();
        const original = first.body.checkout;
        expect(original).toMatchObject({ status: "pending", nextAction: { type: "poll" } });
        const ids = {
          paymentAttemptPublicId: original.paymentAttemptPublicId,
          quotePublicId: checkout.quote.quotePublicId, blockingBasketVersion: checkout.quote.basketVersion,
        };
        expect(during).toMatchObject({ status: 200, body: { obligation: {
          ...ids, state: "open", basketVersion: edited!.quote.basketVersion,
        } } });
        expect(competing).toMatchObject({ status: 409, body: { ...ids, code: "payment_open" } });
        expect((await obligationViaRoute(edited!)).body.obligation).toMatchObject({ ...ids, state: "open" });
        expect(await createViaRoute(edited!, 1)).toMatchObject({ status: 409, body: { ...ids, code: "payment_open" } });
        const replay = await createViaRoute(checkout, 1, { operationId });
        expect(replay.body.paymentAttempt).toMatchObject({
          paymentAttemptPublicId: ids.paymentAttemptPublicId, status: "pending",
          handoff: { sessionId: ids.paymentAttemptPublicId, url: RETURN_URLS[key] },
        });
        expect(stripeMocks.sessions).toHaveLength(sessions);
        expect(fake.intents.size).toBe(1);
        const row = await loadAttempt(String(ids.paymentAttemptPublicId));
        expect(row.status).toBe("provider_handoff");
        await paymentsStatusEvent(key, row.paymentsPaymentId!, "succeeded");
        expect((await obligationViaRoute(edited!)).body.obligation).toMatchObject({
          state: "none", paymentAttemptPublicId: null, quotePublicId: null,
        });
        const repeat = await createViaRoute(edited!, 2);
        expect(repeat.body.checkout.processingOwner).toBe("legacy_qos");
        expect(stripeMocks.sessions).toHaveLength(sessions + 1);
      });

      it("QOS-252 suppresses a cached legacy URL after an edit and keeps both processors blocked", async () => {
        const checkout = await startCheckout(quotes);
        const fake = newFake();
        process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "false";
        const operationId = randomUUID();
        const first = (await createViaRoute(checkout, 1, { operationId })).body.paymentAttempt;
        expect(first.status).toBe("provider_handoff");
        const edited = await editAndRequote(checkout);
        process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "true";
        const replay = (await createViaRoute(checkout, 1, { operationId })).body.paymentAttempt;
        expect(replay.status).toBe("pending");
        expect(replay.handoff.url).not.toEqual(first.handoff.url);
        expect(replay.handoff.sessionId).toBe(first.paymentAttemptPublicId);
        const row = await loadAttempt(String(first.paymentAttemptPublicId));
        for (const [status, needsReconciliation] of [
          ["provider_handoff", false], ["unknown", false], ["failed", true],
          ["expired", true], ["cancelled", true], ["succeeded", true],
        ] as const) {
          await db.update(storefrontCheckoutPaymentAttempts).set({ status, needsReconciliation })
            .where(eq(storefrontCheckoutPaymentAttempts.id, row.id));
          const ids = { paymentAttemptPublicId: row.publicId, quotePublicId: checkout.quote.quotePublicId,
            blockingBasketVersion: checkout.quote.basketVersion };
          expect((await obligationViaRoute(edited)).body.obligation).toMatchObject({ ...ids, state: "open" });
          expect(await createViaRoute(edited, 2)).toMatchObject({ status: 409, body: { code: "payment_open", ...ids } });
        }
        expect(fake.intents.size).toBe(0);
        for (const status of ["failed", "expired", "cancelled"] as const) {
          await db.update(storefrontCheckoutPaymentAttempts).set({ status, needsReconciliation: false })
            .where(eq(storefrontCheckoutPaymentAttempts.id, row.id));
          const { body } = await obligationViaRoute(edited);
          expect(body.obligation.state).toBe("none");
          expect(body.obligation).not.toHaveProperty("blockingBasketVersion");
        }
        expect((await createViaRoute(edited, 2)).body.checkout.processingOwner).toBe("payments_service");
        const stale = await createViaRoute(checkout, 2);
        expect(stale).toMatchObject({ status: 409, body: { code: "basket_version_conflict" } });
        expect(stale.body).not.toHaveProperty("blockingBasketVersion");
        expect(fake.intents.size).toBe(1);
      });

      it("QOS-252 leaves a separate basket available and keeps an unchanged service replay usable", async () => {
        const fake = newFake();
        const checkout = await startCheckout(quotes);
        const independent = await startCheckout(quotes);
        const operationId = randomUUID();
        const response = await createViaRoute(checkout, 2, { operationId });
        expect(response.body.checkout.nextAction.type).toBe("redirect");
        expect(await createViaRoute(checkout, 2, { operationId })).toEqual(response);
        const edited = await editAndRequote(checkout);
        expect((await obligationViaRoute(edited)).body.obligation.state).toBe("open");
        expect((await obligationViaRoute(independent)).body.obligation.state).toBe("none");
        expect((await createViaRoute(independent, 2)).body.checkout.nextAction.type).toBe("redirect");
        expect(fake.intents.size).toBe(2);
        const replay = (await createViaRoute(checkout, 2, { operationId })).body.checkout;
        expect(replay.nextAction.type).toBe("poll");
        expect(replay.paymentAttemptPublicId).toBe(response.body.checkout.paymentAttemptPublicId);
        expect(replay.nextAction).not.toHaveProperty("url");
      });

      it("serializes two independently quoted tabs for one pending basket", async () => {
        const fake = newFake();
        const checkout = await startCheckout(quotes);
        const quote = await issueAuthenticatedCheckoutQuote(db, checkout.request, checkout.context, {
          expectedBasketVersion: checkout.quote.basketVersion, operationId: randomUUID(),
        });
        const tabs = [checkout, { ...checkout, quote }];
        const reads = await Promise.all(tabs.map((tab) => obligationViaRoute(tab)));
        expect(reads.map((read) => read.body.obligation.state)).toEqual(["none", "none"]);
        const results = await Promise.all(tabs.map((tab) => createViaRoute(tab, 2)));
        expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
        const winner = results.find((result) => result.status === 200)!.body.checkout;
        expect(results.find((result) => result.status === 409)!.body).toMatchObject({
          code: "payment_open", paymentAttemptPublicId: winner.paymentAttemptPublicId,
          quotePublicId: winner.quotePublicId,
        });
        expect(fake.intents.size).toBe(1);
      });

      it("blocks stale, expired and newly issued quotes after payment until the basket version changes", async () => {
        const fake = newFake();
        const checkout = await startCheckout(quotes);
        const requote = (expectedBasketVersion = checkout.quote.basketVersion) =>
          issueAuthenticatedCheckoutQuote(db, checkout.request, checkout.context, {
            expectedBasketVersion, operationId: randomUUID(),
          });
        const stale = await requote();
        expect((await obligationViaRoute(checkout)).body.obligation.state).toBe("none");

        // Tab A pays and the merchant rolls back while tab B holds the earlier read.
        const created = await createViaRoute(checkout, 2);
        const row = await loadAttempt(String(created.body.checkout.paymentAttemptPublicId));
        process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "false";
        expect((await paymentsStatusEvent("quotes", row.paymentsPaymentId!, "succeeded")).status).toBe(200);
        const blocked = { status: 409, body: {
          error: "This checkout has already been paid.", code: "already_paid", field: "quotePublicId",
          paymentAttemptPublicId: row.publicId, quotePublicId: checkout.quote.quotePublicId,
        } };
        const sessions = stripeMocks.sessions.length;
        expect(await createViaRoute({ ...checkout, quote: stale }, 1)).toEqual(blocked);
        await expireQuote(stale);
        expect(await createViaRoute({ ...checkout, quote: stale }, 2)).toEqual(blocked);
        expect(await createViaRoute({ ...checkout, quote: await requote() }, 1)).toEqual(blocked);
        expect(stripeMocks.sessions).toHaveLength(sessions);

        const basket = await upsertCustomerAccountBasketLine(db, checkout.request, {
          ...checkout.context, productPublicId: quotes.productPublicId, quantity: 3,
          expectedVersion: checkout.quote.basketVersion,
        });
        expect(basket.version).toBeGreaterThan(checkout.quote.basketVersion);
        expect(await obligationViaRoute(checkout)).toMatchObject({
          status: 409, body: { field: "basketVersion", code: "basket_version_conflict" },
        });
        const repeat = { ...checkout, quote: await requote(basket.version) };
        expect((await obligationViaRoute(repeat)).body.obligation.state).toBe("none");
        const fresh = await createViaRoute(repeat, 1);
        expect(stripeMocks.sessions).toHaveLength(sessions + 1);
        expect(fresh.body.paymentAttempt).toMatchObject({ processingOwner: "legacy_qos", status: "provider_handoff" });
        expect((await createViaRoute(checkout, 2)).body.checkout).toMatchObject({
          paymentAttemptPublicId: row.publicId, processingOwner: "payments_service",
        });
        expect(fake.intents.size).toBe(1);
        await expectSingleAttempt(row);
      });
    });

    it.each(["quotes", "azur"] as const)("labels the %s v2 preview when Stripe is unconfigured", async key => {
      const fake = newFake();
      vi.stubEnv("STRIPE_SECRET_KEY", undefined);
      try {
        const checkout = await startCheckout(key === "quotes" ? quotes : azur);
        const result = await createViaRoute(checkout, 2);
        expect(result.status).toBe(200);
        expect(Object.keys(result.body.checkout).sort()).toEqual(V2_KEYS);
        expect(result.body.checkout).toMatchObject({
          contractVersion: 2, isTest: true, isTerminal: false, status: "provider_handoff",
          quotePublicId: checkout.quote.quotePublicId, quoteVersion: checkout.quote.version,
          totalMinor: checkout.quote.totalMinor, currency: "AED", providerMode: "fixture",
          nextAction: { type: "redirect", isLabelledFixture: true },
        });
        expect(fake.requests).toHaveLength(0);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("creates, resumes and reads the same QOS attempt through contract version 2", async () => {
      const fake = newFake();
      process.env.PAYMENTS_PILOT_AZUR_ENABLED = "true";
      const checkout = await startCheckout(azur);

      const created = await createViaRoute(checkout, 2);
      expect(created.status).toBe(200);
      expect(Object.keys(created.body)).toEqual(["checkout"]);
      const attempt = created.body.checkout;
      expect(Object.keys(attempt).sort()).toEqual(V2_KEYS);
      expect(attempt).toMatchObject({ providerMode: "sandbox", quoteVersion: checkout.quote.version });
      expect(attempt).toMatchObject({
        contractVersion: 2,
        status: "provider_handoff",
        isTerminal: false,
        processingOwner: "payments_service",
        currency: "AED",
        totalMinor: checkout.quote.totalMinor,
        nextAction: { type: "redirect", isLabelledFixture: false },
      });
      expect(new URL(String(attempt.nextAction.url)).hostname).toBe("checkout.stripe.com");

      // Pressing pay again resumes the same attempt and offers the open hosted page, without a second payment.
      const resumed = await createViaRoute(checkout, 2);
      expect(resumed.body.checkout).toMatchObject({
        paymentAttemptPublicId: attempt.paymentAttemptPublicId,
        nextAction: { type: "redirect", url: attempt.nextAction.url },
      });
      expect(fake.intents.size).toBe(1);

      const statusPath = new URL(String(attempt.links.status), "http://localhost");
      expect(statusPath.pathname).toBe(`/api/public/checkout/payment-attempts/${attempt.paymentAttemptPublicId}`);
      expect(Object.fromEntries(statusPath.searchParams)).toEqual({
        contractVersion: "2",
        storefrontPublicId: azur.storefrontPublicId,
        locationPublicId: azur.locationPublicId,
      });

      const status = await statusViaRoute(checkout, String(attempt.paymentAttemptPublicId), 2);
      expect(status.status).toBe(200);
      expect(status.body.checkout).toMatchObject({
        paymentAttemptPublicId: attempt.paymentAttemptPublicId,
        status: "provider_handoff",
        nextAction: { type: "poll", afterMs: 2000 },
      });
      expect(status.body.checkout).not.toHaveProperty("providerReference");
      expect(status.body.checkout).not.toHaveProperty("diagnostics");

      const row = await loadAttempt(String(attempt.paymentAttemptPublicId));
      await paymentsStatusEvent("azur", row.paymentsPaymentId!, "succeeded");
      const latest = await latestViaRoute(checkout, 2);
      expect(latest.body.checkout).toMatchObject({
        paymentAttemptPublicId: attempt.paymentAttemptPublicId,
        status: "succeeded",
        isTerminal: true,
        nextAction: { type: "show_result" },
      });
    });

    it("keeps customers polling through an early event and a verification timeout, then shows the verified result once", async () => {
      const eventId = randomUUID();
      const occurredAt = new Date().toISOString();
      let paymentId = "";
      let early: Awaited<ReturnType<typeof deliverEvent>> | undefined;
      const redeliver = () => deliverEvent("quotes", { paymentId, status: "succeeded", eventId, occurredAt });
      const fake = newFake({
        onCreate: async (intent) => {
          paymentId = intent.id;
          fake.setStatus(intent.id, "succeeded");
          early = await redeliver();
          fake.setReadBehaviour("timeout");
        },
      });
      process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "true";
      const checkout = await startCheckout(quotes);

      const created = await createViaRoute(checkout, 2);
      expect(early?.status).toBe(503);
      const attemptId = String(created.body.checkout.paymentAttemptPublicId);
      expect(created.body.checkout).toMatchObject({ isTerminal: false });
      expect(created.body.checkout.nextAction.type).not.toBe("show_result");

      const whileUnverified = await statusViaRoute(checkout, attemptId, 2);
      expect(whileUnverified.status).toBe(200);
      expect(whileUnverified.body.checkout).toMatchObject({
        status: "pending",
        isTerminal: false,
        nextAction: { type: "poll" },
      });

      const timedOut = await redeliver();
      expect(timedOut.status).toBe(503);
      expect((await statusViaRoute(checkout, attemptId, 2)).body.checkout).toMatchObject({
        status: "pending",
        nextAction: { type: "poll" },
      });

      fake.setReadBehaviour("ok");
      expect(await redeliver()).toMatchObject({ status: 200, body: { outcome: "applied" } });
      const settled = await statusViaRoute(checkout, attemptId, 2);
      expect(settled.body.checkout).toMatchObject({
        status: "succeeded",
        isTerminal: true,
        nextAction: { type: "show_result" },
      });

      expect(await redeliver()).toMatchObject({ status: 200, body: { outcome: "duplicate" } });
      expect((await statusViaRoute(checkout, attemptId, 2)).body.checkout).toEqual(settled.body.checkout);
    });

    it("refuses server-owned fields on a version 2 create and keeps version errors unchanged", async () => {
      const fake = newFake();
      process.env.PAYMENTS_PILOT_QUOTES_ENABLED = "true";
      const checkout = await startCheckout(quotes);

      for (const field of ["tenantPublicId", "merchantReference", "merchantId", "returnUrl", "processingOwner"]) {
        const refused = await createViaRoute(checkout, 2, { extra: { [field]: "ten_azur-caf_4a4b1b59" } });
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({ field });
      }
      for (const field of ["amountMinor", "currency", "providerAccountId"]) {
        expect((await createViaRoute(checkout, 2, { extra: { [field]: "x" } })).status).toBe(400);
      }
      expect(fake.requests).toHaveLength(0);

      const unsupported = await createViaRoute(checkout, 3);
      expect(unsupported).toMatchObject({
        status: 406,
        body: { error: "Unsupported checkout payment contract version 3." },
      });
      const unsupportedStatus = await statusViaRoute(checkout, "pa_unknown", 3);
      expect(unsupportedStatus).toMatchObject({
        status: 406,
        body: { error: "Unsupported checkout payment outcome contract version 3." },
      });
    });

    describe("storefronts without approved return URLs of their own", () => {
      const SHARED_REDIRECT_ENV = {
        STRIPE_CHECKOUT_SUCCESS_URL: "https://quotes.dev.qosapp.com/checkout/success?session_id={CHECKOUT_SESSION_ID}",
        STRIPE_CHECKOUT_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancelled",
      };
      const BLOCKED = {
        status: 403,
        body: {
          error: "Checkout is not available for this storefront yet. No payment was taken.",
          field: "storefrontPublicId",
        },
      };

      afterEach(() => {
        for (const name of [...Object.keys(SHARED_REDIRECT_ENV), "CHECKOUT_PAYMENT_RETURN_BASE_URL"]) {
          delete process.env[name];
        }
      });

      function independentAttempts() {
        return db
          .select({ id: storefrontCheckoutPaymentAttempts.id })
          .from(storefrontCheckoutPaymentAttempts)
          .where(eq(storefrontCheckoutPaymentAttempts.tenantId, independent.tenantId));
      }

      it("blocks an unregistered storefront on contract versions 1 and 2, on the legacy path and with every pilot flag on", async () => {
        const fake = newFake();
        Object.assign(process.env, SHARED_REDIRECT_ENV);

        for (const flags of [[], PILOT_FLAGS]) {
          for (const flag of flags) {
            process.env[flag] = "true";
          }
          const checkout = await startCheckout(independent);
          for (const version of [1, 2]) {
            expect(await createViaRoute(checkout, version)).toEqual(BLOCKED);
          }
          await expect(pay(checkout, `pay_blocked_${randomUUID()}`, paymentsClient(fake))).rejects.toMatchObject({
            statusCode: 403,
            field: "storefrontPublicId",
          });
        }

        expect(await independentAttempts()).toEqual([]);
        expect(fake.requests).toHaveLength(0);
      });

      it("blocks an unregistered storefront when only the return base points at a storefront, and not when redirects come back to QOS", async () => {
        newFake();
        process.env.CHECKOUT_PAYMENT_RETURN_BASE_URL = "https://quotes.dev.qosapp.com";
        expect(await createViaRoute(await startCheckout(independent), 2)).toEqual(BLOCKED);
        expect(await independentAttempts()).toEqual([]);

        delete process.env.CHECKOUT_PAYMENT_RETURN_BASE_URL;
        const local = await createViaRoute(await startCheckout(independent), 1);
        expect(local.status).toBe(200);
        const row = await loadAttempt(String(local.body.paymentAttempt.paymentAttemptPublicId));
        expect(row.processingOwner).toBe("legacy_qos");
        expect(new URL(String(row.returnUrl)).origin).toBe("http://localhost:3000");
      });

      it("keeps Quotes on today's legacy checkout and server-wide redirect while its pilot flag is off", async () => {
        const fake = newFake();
        Object.assign(process.env, SHARED_REDIRECT_ENV);

        for (const version of [1, 2]) {
          const created = await createViaRoute(await startCheckout(quotes), version);
          expect(created.status).toBe(200);
          const attempt = version === 1 ? created.body.paymentAttempt : created.body.checkout;
          expect(attempt.processingOwner).toBe("legacy_qos");
          expect(await loadAttempt(String(attempt.paymentAttemptPublicId))).toMatchObject({
            processingOwner: "legacy_qos",
            returnUrl: SHARED_REDIRECT_ENV.STRIPE_CHECKOUT_SUCCESS_URL,
            cancelUrl: SHARED_REDIRECT_ENV.STRIPE_CHECKOUT_CANCEL_URL,
          });
          expect(stripeMocks.sessions.at(-1)).toEqual({
            paymentAttemptPublicId: attempt.paymentAttemptPublicId,
            returnUrl: SHARED_REDIRECT_ENV.STRIPE_CHECKOUT_SUCCESS_URL,
            cancelUrl: SHARED_REDIRECT_ENV.STRIPE_CHECKOUT_CANCEL_URL,
          });
        }
        expect(fake.requests).toHaveLength(0);
      });

      it.each([
        ["quotes", "PAYMENTS_PILOT_QUOTES_ENABLED", "https://quotes.dev.qosapp.com"],
        ["azur", "PAYMENTS_PILOT_AZUR_ENABLED", "https://azur-storefront.test"],
      ] as const)("checks %s out through Payments and back to its own storefront", async (key, flag, origin) => {
        const fake = newFake();
        Object.assign(process.env, SHARED_REDIRECT_ENV);
        process.env[flag] = "true";
        const store = key === "quotes" ? quotes : azur;
        expect(store.locationPublicId).toBe(key === "azur" ? "loc_al-warqaa_a8e66638" : "loc_quotes_hbz");

        const created = await createViaRoute(await startCheckout(store), 2);
        expect(created.status).toBe(200);
        expect(created.body.checkout).toMatchObject({
          processingOwner: "payments_service",
          nextAction: { type: "redirect" },
        });
        const row = await loadAttempt(String(created.body.checkout.paymentAttemptPublicId));
        expect(row).toMatchObject({
          processingOwner: "payments_service",
          paymentsMerchantKey: key,
          returnUrl: RETURN_URLS[key],
          cancelUrl: PILOT_ENV[key === "quotes" ? "PAYMENTS_QUOTES_CANCEL_URL" : "PAYMENTS_AZUR_CANCEL_URL"],
        });
        expect(new URL(String(row.returnUrl)).origin).toBe(origin);
        expect(new URL(String(row.cancelUrl)).origin).toBe(origin);
        expect(fake.requests).toHaveLength(1);
      });
    });

    describe("Azur's own return on the legacy QOS path", () => {
      const SHARED_REDIRECT_ENV = {
        STRIPE_CHECKOUT_SUCCESS_URL: "https://quotes.dev.qosapp.com/checkout/success?session_id={CHECKOUT_SESSION_ID}",
        STRIPE_CHECKOUT_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancelled",
      };
      const AZUR_LEGACY_SUCCESS_URL = `${RETURN_URLS.azur}?session_id={CHECKOUT_SESSION_ID}`;
      const AZUR_CANCEL_URL = PILOT_ENV.PAYMENTS_AZUR_CANCEL_URL;
      // Azur's success page only looks a legacy session up when session_id matches this.
      const AZUR_SESSION_ID_PATTERN = /^cs_[A-Za-z0-9_-]{1,197}$/;
      const UNAVAILABLE = {
        status: 503,
        body: { error: "Payments are temporarily unavailable for this storefront. No payment was taken." },
      };

      beforeEach(() => {
        Object.assign(process.env, SHARED_REDIRECT_ENV);
        stripeMocks.sessions.length = 0;
      });

      afterEach(() => {
        for (const name of Object.keys(SHARED_REDIRECT_ENV)) {
          delete process.env[name];
        }
        process.env.PAYMENTS_AZUR_RETURN_URL = PILOT_ENV.PAYMENTS_AZUR_RETURN_URL;
        process.env.PAYMENTS_AZUR_CANCEL_URL = PILOT_ENV.PAYMENTS_AZUR_CANCEL_URL;
      });

      /** What Stripe does with success_url once the customer pays. */
      function stripeSuccessRedirect(successUrl: string, sessionId: string) {
        return new URL(successUrl.replace("{CHECKOUT_SESSION_ID}", sessionId));
      }

      async function outcomeBySessionViaRoute(checkout: Checkout, providerReference: string) {
        const response = await providerSessionOutcomeGET(
          routeRequest(checkout, `/api/public/checkout/provider-sessions/${providerReference}/outcome`, 1),
          { params: Promise.resolve({ providerReference }) },
        );
        return { status: response.status, body: (await response.json()) as Json };
      }

      function azurAttempts() {
        return db
          .select({ id: storefrontCheckoutPaymentAttempts.id })
          .from(storefrontCheckoutPaymentAttempts)
          .where(eq(storefrontCheckoutPaymentAttempts.tenantId, azur.tenantId));
      }

      async function legacyAzurCheckout(version: 1 | 2) {
        const checkout = await startCheckout(azur);
        const created = await createViaRoute(checkout, version);
        expect(created.status).toBe(200);
        const attempt = version === 1 ? created.body.paymentAttempt : created.body.checkout;
        expect(attempt.processingOwner).toBe("legacy_qos");
        const attemptId = String(attempt.paymentAttemptPublicId);
        const row = await loadAttempt(attemptId);
        const session = stripeMocks.sessions.find((entry) => entry.paymentAttemptPublicId === attemptId);
        return { checkout, attemptId, row, session };
      }

      it.each([1, 2] as const)(
        "returns a paid legacy Azur checkout (contract v%s, pilot off) to Azur's success page, which resolves the Stripe session",
        async (version) => {
          const fake = newFake();
          const { checkout, attemptId, row, session } = await legacyAzurCheckout(version);

          expect(session).toEqual({ paymentAttemptPublicId: attemptId, returnUrl: AZUR_LEGACY_SUCCESS_URL, cancelUrl: AZUR_CANCEL_URL });
          expect(row).toMatchObject({ returnUrl: AZUR_LEGACY_SUCCESS_URL, cancelUrl: AZUR_CANCEL_URL });

          const sessionId = String(row.providerReference);
          const landing = stripeSuccessRedirect(session!.returnUrl, sessionId);
          expect(landing.origin).toBe("https://azur-storefront.test");
          expect(landing.pathname).toBe("/checkout/success");
          expect(landing.searchParams.get("session_id")).toBe(sessionId);
          expect(sessionId).toMatch(AZUR_SESSION_ID_PATTERN);

          await reconcileLabelledFixturePaymentOutcome(db, {
            tenantId: azur.tenantId,
            paymentAttemptPublicId: attemptId,
            outcome: "succeeded",
          });
          const resolved = await outcomeBySessionViaRoute(checkout, landing.searchParams.get("session_id")!);
          expect(resolved.status).toBe(200);
          expect(resolved.body.outcome).toMatchObject({
            paymentAttemptPublicId: attemptId,
            processingOwner: "legacy_qos",
            status: "succeeded",
          });
          expect(fake.requests).toHaveLength(0);
        },
      );

      it("returns a cancelled legacy Azur checkout (pilot off) to Azur's cancelled page with the outcome readable", async () => {
        newFake();
        const { checkout, attemptId, row, session } = await legacyAzurCheckout(2);

        const landing = new URL(session!.cancelUrl);
        expect(landing.origin).toBe("https://azur-storefront.test");
        expect(landing.pathname).toBe("/checkout/cancel");

        await reconcileLabelledFixturePaymentOutcome(db, {
          tenantId: azur.tenantId,
          paymentAttemptPublicId: attemptId,
          outcome: "cancelled",
        });
        expect((await statusViaRoute(checkout, attemptId, 2)).body.checkout).toMatchObject({
          paymentAttemptPublicId: attemptId,
          status: "cancelled",
          isTerminal: true,
        });
        expect((await outcomeBySessionViaRoute(checkout, String(row.providerReference))).body.outcome).toMatchObject({
          paymentAttemptPublicId: attemptId,
          status: "cancelled",
        });
      });

      it.each([
        ["succeeded", "succeeded"],
        ["canceled", "cancelled"],
      ] as const)(
        "returns an Al Warqaa Payments checkout (pilot on) to Azur and shows it %s",
        async (paymentsStatus, qosStatus) => {
          const fake = newFake();
          process.env.PAYMENTS_PILOT_AZUR_ENABLED = "true";
          const checkout = await startCheckout(azur);
          expect(checkout.context.locationPublicId).toBe("loc_al-warqaa_a8e66638");

          const created = await createViaRoute(checkout, 2);
          expect(created.body.checkout).toMatchObject({ processingOwner: "payments_service", nextAction: { type: "redirect" } });
          const attemptId = String(created.body.checkout.paymentAttemptPublicId);
          const row = await loadAttempt(attemptId);
          expect(row).toMatchObject({ returnUrl: RETURN_URLS.azur, cancelUrl: AZUR_CANCEL_URL });
          expect(stripeMocks.sessions).toEqual([]);

          await paymentsStatusEvent("azur", row.paymentsPaymentId!, paymentsStatus);
          expect((await statusViaRoute(checkout, attemptId, 2)).body.checkout).toMatchObject({
            paymentAttemptPublicId: attemptId,
            processingOwner: "payments_service",
            status: qosStatus,
            isTerminal: true,
          });
          expect((await statusViaRoute(checkout, attemptId, 1)).body.outcome).toMatchObject({ status: qosStatus });
          expect(fake.requests.filter((request) => request.method === "POST")).toHaveLength(1);
        },
      );

      it.each([
        ["no return URL", { PAYMENTS_AZUR_RETURN_URL: "" }],
        ["no cancel URL", { PAYMENTS_AZUR_CANCEL_URL: "" }],
        ["a plain HTTP return URL", { PAYMENTS_AZUR_RETURN_URL: "http://azur-storefront.test/checkout/success" }],
        ["a cancel URL on another origin", { PAYMENTS_AZUR_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancelled" }],
        ["a fragment in the return URL", { PAYMENTS_AZUR_RETURN_URL: `${RETURN_URLS.azur}#paid` }],
      ])(
        "refuses a legacy Azur checkout with %s before saving an attempt or calling Stripe, and leaves Quotes working",
        async (_name, overrides) => {
          const fake = newFake();
          Object.assign(process.env, overrides);
          const before = (await azurAttempts()).length;

          const checkout = await startCheckout(azur);
          for (const version of [1, 2]) {
            expect(await createViaRoute(checkout, version)).toEqual(UNAVAILABLE);
          }
          expect((await azurAttempts()).length).toBe(before);
          expect(stripeMocks.sessions).toEqual([]);
          expect(fake.requests).toHaveLength(0);

          const quotesCreated = await createViaRoute(await startCheckout(quotes), 2);
          expect(quotesCreated.status).toBe(200);
          expect(stripeMocks.sessions.map((entry) => entry.returnUrl)).toEqual([
            SHARED_REDIRECT_ENV.STRIPE_CHECKOUT_SUCCESS_URL,
          ]);
        },
      );
    });

    describe("customer payment isolation (QOS-251 / ZP-1144)", () => {
      const isolationMatrix = [
        ["quotes", "legacy_qos"],
        ["quotes", "payments_service"],
        ["azur", "legacy_qos"],
        ["azur", "payments_service"],
      ] as const;

      function storeFor(key: "quotes" | "azur") {
        return key === "quotes" ? quotes : azur;
      }

      function otherStoreFor(key: "quotes" | "azur") {
        return key === "quotes" ? azur : quotes;
      }

      function setOwner(storeKey: "quotes" | "azur", owner: "legacy_qos" | "payments_service") {
        const flag = storeKey === "quotes" ? "PAYMENTS_PILOT_QUOTES_ENABLED" : "PAYMENTS_PILOT_AZUR_ENABLED";
        if (owner === "payments_service") {
          process.env[flag] = "true";
          return;
        }
        delete process.env[flag];
      }

      function asActor(target: Checkout, actor: Checkout): Checkout {
        return { ...target, request: actor.request };
      }

      function signedOut(checkout: Checkout): Checkout {
        return { ...checkout, request: new Request(checkout.request.url) };
      }

      async function obligationResponse(checkout: Checkout, version = 2, change?: (url: URL) => void) {
        const request = routeRequest(checkout, "/api/public/checkout/payment-obligations", version);
        const url = new URL(request.url);
        url.searchParams.set("basketPublicId", checkout.quote.basketPublicId);
        url.searchParams.set("basketVersion", String(checkout.quote.basketVersion));
        change?.(url);
        const response = await paymentObligationsGET(new Request(url, { headers: request.headers }));
        return { status: response.status, body: (await response.json()) as Json, headers: response.headers };
      }

      // The SDK sends only the four existing identifiers, never a create operation.
      async function resumeViaRoute(
        checkout: Checkout, attemptId: string, version: 1 | 2, overrides: Record<string, unknown> = {},
      ) {
        const response = await paymentAttemptsPOST(
          routeRequest(checkout, "/api/public/checkout/payment-attempts", version, {
            method: "POST",
            body: JSON.stringify({
              resumeAttemptId: attemptId,
              quotePublicId: checkout.quote.quotePublicId,
              basketPublicId: checkout.quote.basketPublicId,
              basketVersion: checkout.quote.basketVersion,
              ...overrides,
            }),
          }),
        );
        return { status: response.status, body: (await response.json()) as Json };
      }

      for (const key of ["quotes", "azur"] as const) {
        it.each([1, 2] as const)(`${key} v%s: two tabs resume the original hosted session without provider I/O`, async version => {
          const fake = newFake();
          const { checkout, response } = await startServicePayment(storeFor(key), fake);
          const id = response.paymentAttemptPublicId;
          expect(response.handoff.url).toMatch(/^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
          const calls = fake.requests.length;
          const tabs = await Promise.all([
            resumeViaRoute(checkout, id, version),
            resumeViaRoute(checkout, id, version),
          ]);
          for (const tab of tabs) {
            expect(tab.status).toBe(200);
            if (version === 2) expect(tab.body.checkout).toMatchObject({ providerMode: "sandbox", quoteVersion: checkout.quote.version });
            const result = version === 1 ? tab.body.paymentAttempt : tab.body.checkout;
            expect(result).toMatchObject({
              contractVersion: version, paymentAttemptPublicId: id, status: "provider_handoff",
              totalMinor: checkout.quote.totalMinor, currency: "AED",
            });
            expect(version === 1 ? result.handoff.url : result.nextAction.url).toBe(response.handoff.url);
          }
          expect(fake.requests).toHaveLength(calls);
          expect(fake.intents.size).toBe(1);
        }, 20000);

        it(`${key}: resume rejects a different customer, signed-out browser or different store`, async () => {
          const fake = newFake();
          const { checkout, response } = await startServicePayment(storeFor(key), fake);
          const other = await startCheckout(storeFor(key));
          const foreign = await startCheckout(otherStoreFor(key));
          const calls = fake.requests.length;
          for (const actor of [asActor(checkout, other), signedOut(checkout), { ...checkout, context: foreign.context }]) {
            const result = await resumeViaRoute(actor, response.paymentAttemptPublicId, 2);
            expect([401, 403, 404, 409]).toContain(result.status);
            expect(JSON.stringify(result.body)).not.toContain("checkout.stripe.com");
          }
          expect(fake.requests).toHaveLength(calls);
        }, 20000);

        it(`${key}: stale basket, mismatched quote and extra create fields cannot resume`, async () => {
          const fake = newFake();
          const { checkout, response } = await startServicePayment(storeFor(key), fake);
          const id = response.paymentAttemptPublicId;
          const calls = fake.requests.length;
          expect((await resumeViaRoute(checkout, id, 2, { quotePublicId: "qt_other" })).status).toBe(409);
          expect((await resumeViaRoute(checkout, id, 2, { operationId: randomUUID() })).status).toBe(400);
          await upsertCustomerAccountBasketLine(db, checkout.request, {
            ...checkout.context, productPublicId: checkout.store.productPublicId, quantity: 3,
            expectedVersion: checkout.quote.basketVersion,
          });
          expect((await resumeViaRoute(checkout, id, 2)).status).toBe(409);
          expect(fake.requests).toHaveLength(calls);
        }, 20000);

        it(`${key}: verified Payments cancellation releases the unchanged basket and blocks stale resume`, async () => {
          const fake = newFake();
          const { checkout, response, row } = await startServicePayment(storeFor(key), fake);
          const before = await getCustomerAccountBasket(db, checkout.request, checkout.context);
          expect((await obligationResponse(checkout)).body.obligation.state).toBe("open");
          const event = await paymentsStatusEvent(key, row.paymentsPaymentId!, "canceled");
          expect(event.status).toBe(200);
          expect(await loadAttempt(response.paymentAttemptPublicId)).toMatchObject({
            status: "cancelled", needsReconciliation: false,
          });
          const calls = fake.requests.length;
          expect((await resumeViaRoute(checkout, response.paymentAttemptPublicId, 2)).status).toBe(409);
          expect((await obligationResponse(checkout)).body.obligation.state).toBe("none");
          expect(await getCustomerAccountBasket(db, checkout.request, checkout.context)).toMatchObject({
            basketPublicId: checkout.quote.basketPublicId, version: before.version, itemCount: 2,
          });
          expect(fake.requests).toHaveLength(calls);
          expect(fake.intents.size).toBe(1);
        }, 20000);
      }

      async function attemptResponse(checkout: Checkout, paymentAttemptPublicId: string, version = 2) {
        const response = await paymentAttemptGET(
          routeRequest(checkout, `/api/public/checkout/payment-attempts/${paymentAttemptPublicId}`, version),
          { params: Promise.resolve({ paymentAttemptPublicId }) },
        );
        return { status: response.status, body: (await response.json()) as Json, headers: response.headers };
      }

      async function latestResponse(checkout: Checkout, version = 2) {
        const response = await latestReturnGET(
          routeRequest(checkout, "/api/public/checkout/payment-returns/latest", version),
        );
        return { status: response.status, body: (await response.json()) as Json, headers: response.headers };
      }

      async function providerOutcomeResponse(checkout: Checkout, providerReference: string) {
        const response = await providerSessionOutcomeGET(
          routeRequest(checkout, `/api/public/checkout/provider-sessions/${providerReference}/outcome`, 1),
          { params: Promise.resolve({ providerReference }) },
        );
        return { status: response.status, body: (await response.json()) as Json, headers: response.headers };
      }

      async function createWithQuote(actor: Checkout, quote: Checkout["quote"], version = 2) {
        const response = await paymentAttemptsPOST(
          routeRequest(actor, "/api/public/checkout/payment-attempts", version, {
            method: "POST",
            body: JSON.stringify({
              operationId: `pay_iso_${randomUUID()}`,
              quotePublicId: quote.quotePublicId,
              expectedQuoteVersion: quote.version,
              returnPath: "/checkout/success",
              cancelPath: "/checkout/cancelled",
            }),
          }),
        );
        return { status: response.status, body: (await response.json()) as Json, headers: response.headers };
      }

      async function ledger() {
        const attempts = await db
          .select({
            publicId: storefrontCheckoutPaymentAttempts.publicId,
            status: storefrontCheckoutPaymentAttempts.status,
            processingOwner: storefrontCheckoutPaymentAttempts.processingOwner,
            providerReference: storefrontCheckoutPaymentAttempts.providerReference,
            paymentsPaymentId: storefrontCheckoutPaymentAttempts.paymentsPaymentId,
            needsReconciliation: storefrontCheckoutPaymentAttempts.needsReconciliation,
          })
          .from(storefrontCheckoutPaymentAttempts)
          .orderBy(storefrontCheckoutPaymentAttempts.publicId);
        const refunds = await db
          .select({
            publicId: storefrontCheckoutPaymentRefunds.publicId,
            status: storefrontCheckoutPaymentRefunds.status,
            amountMinor: storefrontCheckoutPaymentRefunds.amountMinor,
          })
          .from(storefrontCheckoutPaymentRefunds)
          .orderBy(storefrontCheckoutPaymentRefunds.publicId);
        const events = await db
          .select({
            providerEventId: storefrontCheckoutProviderEvents.providerEventId,
            processingStatus: storefrontCheckoutProviderEvents.processingStatus,
          })
          .from(storefrontCheckoutProviderEvents)
          .orderBy(storefrontCheckoutProviderEvents.providerEventId);
        const operations = await db
          .select({
            operationId: storefrontCheckoutPaymentOperations.operationId,
            customerUserId: storefrontCheckoutPaymentOperations.customerUserId,
            paymentAttemptId: storefrontCheckoutPaymentOperations.paymentAttemptId,
            requestHash: storefrontCheckoutPaymentOperations.requestHash,
          })
          .from(storefrontCheckoutPaymentOperations)
          .orderBy(storefrontCheckoutPaymentOperations.operationId);
        return { attempts, refunds, events, operations };
      }

      async function commerceState() {
        const baskets = await db
          .select({
            publicId: storefrontCustomerBaskets.publicId,
            customerUserId: storefrontCustomerBaskets.customerUserId,
            menuId: storefrontCustomerBaskets.menuId,
            version: storefrontCustomerBaskets.version,
            status: storefrontCustomerBaskets.status,
            updatedAt: storefrontCustomerBaskets.updatedAt,
          })
          .from(storefrontCustomerBaskets)
          .orderBy(storefrontCustomerBaskets.publicId);
        const lines = await db
          .select({
            publicId: storefrontCustomerBasketLines.publicId,
            basketId: storefrontCustomerBasketLines.basketId,
            productPublicId: storefrontCustomerBasketLines.productPublicId,
            quantity: storefrontCustomerBasketLines.quantity,
            unitAmountMinor: storefrontCustomerBasketLines.unitAmountMinor,
            updatedAt: storefrontCustomerBasketLines.updatedAt,
          })
          .from(storefrontCustomerBasketLines)
          .orderBy(storefrontCustomerBasketLines.publicId);
        const quotes = await db
          .select({
            publicId: storefrontCheckoutQuotes.publicId,
            customerUserId: storefrontCheckoutQuotes.customerUserId,
            basketId: storefrontCheckoutQuotes.basketId,
            version: storefrontCheckoutQuotes.version,
            basketVersion: storefrontCheckoutQuotes.basketVersion,
            expiresAt: storefrontCheckoutQuotes.expiresAt,
          })
          .from(storefrontCheckoutQuotes)
          .orderBy(storefrontCheckoutQuotes.publicId);
        return { baskets, lines, quotes, ...(await ledger()) };
      }

      function providerState(fake: ReturnType<typeof newFake>) {
        return {
          paymentsRequests: fake.requests.map((entry) => ({
            method: entry.method,
            path: entry.path,
            body: entry.body,
          })),
          paymentsIntents: [...fake.intents.keys()].sort(),
          stripeSessions: stripeMocks.sessions.map((entry) => ({ ...entry })),
        };
      }

      async function denialSnapshot(fake: ReturnType<typeof newFake>) {
        return { commerce: await commerceState(), providers: providerState(fake) };
      }

      async function signInPilotCustomer(store: SeededStore) {
        customerCounter += 1;
        const email = `pilot-${store.key}-${customerCounter}@example.com`;
        const auth = getCustomerAuth();
        await auth.api.signUpEmail({ body: { email, password: "Password123!", name: "Pilot customer" } });
        await db.update(customerAuthUsers).set({ emailVerified: true }).where(eq(customerAuthUsers.email, email));
        const signIn = await auth.api.signInEmail({
          body: { email, password: "Password123!", rememberMe: true },
          asResponse: true,
        });
        const request = new Request("http://localhost/api/public/checkout/payment-attempts", {
          headers: { Cookie: extractSessionCookie(signIn.headers.get("set-cookie")) },
        });
        const session = await getCustomerSessionFromRequest(request);
        expect(session?.user.id).toBeTruthy();
        return { request, email, userId: session!.user.id };
      }

      async function pointBasketAtOtherMenu(basketPublicId: string, store: SeededStore) {
        const [basket] = await db
          .select()
          .from(storefrontCustomerBaskets)
          .where(eq(storefrontCustomerBaskets.publicId, basketPublicId))
          .limit(1);
        expect(basket).toBeDefined();
        const [published] = await db
          .select()
          .from(catalogueMenus)
          .where(eq(catalogueMenus.publicId, store.menuPublicId))
          .limit(1);
        expect(published).toBeDefined();
        const [otherMenu] = await db
          .insert(catalogueMenus)
          .values({
            tenantId: published!.tenantId,
            brandId: published!.brandId,
            publicId: `men_iso_alt_${randomUUID().slice(0, 8)}`,
            internalName: `iso-alt-${randomUUID().slice(0, 8)}`,
            status: "draft",
            provenance: "operator_entered",
          })
          .returning();
        expect(otherMenu.id).not.toBe(basket!.menuId);
        await db
          .update(storefrontCustomerBaskets)
          .set({ menuId: otherMenu.id })
          .where(eq(storefrontCustomerBaskets.id, basket!.id));
        const [stale] = await db
          .select()
          .from(storefrontCustomerBaskets)
          .where(eq(storefrontCustomerBaskets.id, basket!.id))
          .limit(1);
        expect(stale.menuId).toBe(otherMenu.id);
        return { basketId: basket!.id, originalMenuId: basket!.menuId, staleMenuId: otherMenu.id };
      }

      function secretsFrom(
        checkout: Checkout,
        created: { body: Json },
        row: Awaited<ReturnType<typeof loadAttempt>>,
        email?: string,
      ) {
        const payload = (created.body.checkout ?? created.body.paymentAttempt) as Json;
        return [
          String(payload.paymentAttemptPublicId),
          String(payload.quotePublicId),
          checkout.quote.quotePublicId,
          checkout.quote.basketPublicId,
          row.publicId,
          row.providerReference,
          row.paymentsPaymentId,
          payload.nextAction?.url,
          email,
        ].filter((value): value is string => Boolean(value));
      }

      function expectDenied(
        result: { status: number; body: Json; headers: Headers },
        secrets: string[],
      ) {
        expect([401, 404]).toContain(result.status);
        expect(result.headers.get("cache-control")).toBe("private, no-store");
        expect(result.headers.get("vary")).toBe("Cookie");
        for (const key of [
          "obligation",
          "outcome",
          "checkout",
          "paymentAttempt",
          "totalMinor",
          "amountMinor",
          "processingOwner",
          "providerReference",
          "receipt",
          "paymentAttemptPublicId",
          "quotePublicId",
        ]) {
          expect(result.body).not.toHaveProperty(key);
        }
        const rendered = `${JSON.stringify(result.body)}\n${[...result.headers.entries()]
          .map(([name, value]) => `${name}: ${value}`)
          .join("\n")}`;
        for (const secret of secrets) {
          expect(rendered).not.toContain(secret);
        }
        expect(rendered).not.toMatch(/signed-in customer/i);
      }

      async function settleOwnedPayment(
        store: SeededStore,
        owner: "legacy_qos" | "payments_service",
        paymentAttemptPublicId: string,
      ) {
        if (owner === "payments_service") {
          const row = await loadAttempt(paymentAttemptPublicId);
          expect(row.paymentsPaymentId).toBeTruthy();
          await paymentsStatusEvent(store.key as "quotes" | "azur", row.paymentsPaymentId!, "succeeded");
          return;
        }
        await reconcileLabelledFixturePaymentOutcome(db, {
          tenantId: store.tenantId,
          paymentAttemptPublicId,
          outcome: "succeeded",
          fixtureEventId: `evt_iso_${randomUUID()}`,
        });
      }

      it.each(isolationMatrix)(
        "%s %s: two customers retrieve only their own attempts, receipts and obligations; denied access discloses nothing and does not charge or fulfil",
        async (storeKey, owner) => {
          const fake = newFake();
          const store = storeFor(storeKey);
          const other = otherStoreFor(storeKey);
          setOwner(storeKey, owner);

          const alice = await startCheckout(store);
          const bob = await startCheckout(store);
          const carol = await startCheckout(other);
          const alicePay = await createViaRoute(alice, 2);
          const bobPay = await createViaRoute(bob, 2);
          expect(alicePay.status).toBe(200);
          expect(bobPay.status).toBe(200);
          expect(alicePay.body.checkout.processingOwner).toBe(owner);
          expect(bobPay.body.checkout.processingOwner).toBe(owner);

          const aliceId = String(alicePay.body.checkout.paymentAttemptPublicId);
          const bobId = String(bobPay.body.checkout.paymentAttemptPublicId);
          expect(aliceId).not.toBe(bobId);
          const aliceRow = await loadAttempt(aliceId);
          const aliceSecrets = secretsFrom(alice, alicePay, aliceRow, `pilot-${storeKey}-`);

          await settleOwnedPayment(store, owner, aliceId);

          const aliceAttempt = await attemptResponse(alice, aliceId);
          const aliceLatest = await latestResponse(alice);
          const aliceObligation = await obligationResponse(alice);
          expect(aliceAttempt).toMatchObject({
            status: 200,
            body: { checkout: { paymentAttemptPublicId: aliceId, status: "succeeded", processingOwner: owner } },
          });
          expect(aliceLatest).toMatchObject({
            status: 200,
            body: { checkout: { paymentAttemptPublicId: aliceId, status: "succeeded" } },
          });
          expect(aliceObligation).toMatchObject({
            status: 200,
            body: { obligation: { state: "paid", paymentAttemptPublicId: aliceId, basketPublicId: alice.quote.basketPublicId } },
          });
          expect(aliceAttempt.headers.get("cache-control")).toBe("private, no-store");
          expect(aliceLatest.headers.get("cache-control")).toBe("private, no-store");
          expect(aliceObligation.headers.get("vary")).toBe("Cookie");

          const bobAttempt = await attemptResponse(bob, bobId);
          const bobLatest = await latestResponse(bob);
          const bobObligation = await obligationResponse(bob);
          const bobLatestOnAliceStorefront = await latestResponse(asActor(alice, bob));
          expect(bobAttempt.body.checkout.paymentAttemptPublicId).toBe(bobId);
          expect(bobLatest.body.checkout.paymentAttemptPublicId).toBe(bobId);
          expect(bobObligation.body.obligation.paymentAttemptPublicId).toBe(bobId);
          expect(bobLatestOnAliceStorefront).toMatchObject({
            status: 200,
            body: { checkout: { paymentAttemptPublicId: bobId } },
          });
          expect(JSON.stringify(bobLatest.body)).not.toContain(aliceId);
          expect(JSON.stringify(bobObligation.body)).not.toContain(aliceId);
          expect(JSON.stringify(bobLatestOnAliceStorefront.body)).not.toContain(aliceId);

          if (owner === "legacy_qos" && aliceRow.providerReference) {
            const ownReceipt = await providerOutcomeResponse(alice, aliceRow.providerReference);
            expect(ownReceipt).toMatchObject({
              status: 200,
              body: { outcome: { paymentAttemptPublicId: aliceId } },
            });
          }

          const beforeDenial = await denialSnapshot(fake);
          const missingQuote = {
            ...alice.quote,
            quotePublicId: `qt_missing_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          };

          const stolenAttempt = await attemptResponse(asActor(alice, bob), aliceId);
          const stolenObligation = await obligationResponse(asActor(alice, bob));
          const stolenCreate = await createWithQuote(asActor(alice, bob), alice.quote);
          const missingCreate = await createWithQuote(asActor(alice, bob), missingQuote);
          const anonymousAttempt = await attemptResponse(signedOut(alice), aliceId);
          const anonymousLatest = await latestResponse(signedOut(alice));
          const anonymousObligation = await obligationResponse(signedOut(alice));
          const anonymousCreate = await createWithQuote(signedOut(alice), alice.quote);
          const foreignAttempt = await attemptResponse(asActor(alice, carol), aliceId);
          const foreignObligation = await obligationResponse(asActor(alice, carol));
          const foreignCreate = await createWithQuote(asActor(alice, carol), alice.quote);
          const v1StolenAttempt = await attemptResponse(asActor(alice, bob), aliceId, 1);

          expectDenied(stolenAttempt, aliceSecrets);
          expectDenied(stolenObligation, aliceSecrets);
          expectDenied(stolenCreate, aliceSecrets);
          expectDenied(missingCreate, aliceSecrets);
          expectDenied(anonymousAttempt, aliceSecrets);
          expectDenied(anonymousLatest, aliceSecrets);
          expectDenied(anonymousObligation, aliceSecrets);
          expectDenied(anonymousCreate, aliceSecrets);
          expectDenied(foreignAttempt, aliceSecrets);
          expectDenied(foreignObligation, aliceSecrets);
          expectDenied(foreignCreate, aliceSecrets);
          expectDenied(v1StolenAttempt, aliceSecrets);
          expect(anonymousAttempt.status).toBe(401);
          expect(anonymousLatest.status).toBe(401);
          expect(anonymousObligation.status).toBe(401);
          expect(anonymousCreate.status).toBe(401);
          expect(stolenCreate.status).toBe(404);
          expect(stolenCreate.status).toBe(missingCreate.status);
          expect(stolenCreate.body).toEqual(missingCreate.body);
          expect(foreignCreate.status).toBe(missingCreate.status);
          expect(foreignCreate.body).toEqual(missingCreate.body);

          if (aliceRow.providerReference) {
            expectDenied(await providerOutcomeResponse(asActor(alice, bob), aliceRow.providerReference), aliceSecrets);
            expectDenied(await providerOutcomeResponse(asActor(alice, carol), aliceRow.providerReference), aliceSecrets);
            expectDenied(await providerOutcomeResponse(signedOut(alice), aliceRow.providerReference), aliceSecrets);
          }

          expect(await denialSnapshot(fake)).toEqual(beforeDenial);
        },
      );

      it.each(isolationMatrix)(
        "%s %s: expired, signed-out and switched sessions cannot read or act on the prior customer's payment",
        async (storeKey, owner) => {
          const fake = newFake();
          const store = storeFor(storeKey);
          setOwner(storeKey, owner);

          const alice = await startCheckout(store);
          const alicePay = await createViaRoute(alice, 2);
          expect(alicePay.status).toBe(200);
          const aliceId = String(alicePay.body.checkout.paymentAttemptPublicId);
          await settleOwnedPayment(store, owner, aliceId);
          const aliceRow = await loadAttempt(aliceId);
          const aliceSecrets = secretsFrom(alice, alicePay, aliceRow, `pilot-${storeKey}-`);

          const session = await getCustomerSessionFromRequest(alice.request);
          expect(session?.user.id).toBeTruthy();
          await db
            .update(customerAuthSessions)
            .set({ expiresAt: new Date(Date.now() - 60_000) })
            .where(eq(customerAuthSessions.userId, session!.user.id));

          const afterExpire = await denialSnapshot(fake);
          const expiredAttempt = await attemptResponse(alice, aliceId);
          const expiredLatest = await latestResponse(alice);
          const expiredObligation = await obligationResponse(alice);
          const expiredCreate = await createWithQuote(alice, alice.quote);
          expectDenied(expiredAttempt, aliceSecrets);
          expectDenied(expiredLatest, aliceSecrets);
          expectDenied(expiredObligation, aliceSecrets);
          expectDenied(expiredCreate, aliceSecrets);
          expect(expiredAttempt.status).toBe(401);
          expect(expiredLatest.status).toBe(401);
          expect(expiredObligation.status).toBe(401);
          expect(await denialSnapshot(fake)).toEqual(afterExpire);

          const live = await startCheckout(store);
          const livePay = await createViaRoute(live, 2);
          expect(livePay.status).toBe(200);
          const liveId = String(livePay.body.checkout.paymentAttemptPublicId);
          const liveRow = await loadAttempt(liveId);
          const liveSecrets = secretsFrom(live, livePay, liveRow, `pilot-${storeKey}-`);
          await getCustomerAuth().api.signOut({ headers: live.request.headers });

          const afterSignOut = await denialSnapshot(fake);
          const signedOutAttempt = await attemptResponse(live, liveId);
          const signedOutLatest = await latestResponse(live);
          const signedOutObligation = await obligationResponse(live);
          const signedOutCreate = await createWithQuote(live, live.quote);
          expectDenied(signedOutAttempt, liveSecrets);
          expectDenied(signedOutLatest, liveSecrets);
          expectDenied(signedOutObligation, liveSecrets);
          expectDenied(signedOutCreate, liveSecrets);
          expect(signedOutAttempt.status).toBe(401);
          expect(await denialSnapshot(fake)).toEqual(afterSignOut);

          const switched = await startCheckout(store);
          const afterSwitch = await denialSnapshot(fake);
          const switchedAttempt = await attemptResponse(asActor(alice, switched), aliceId);
          const switchedObligation = await obligationResponse(asActor(alice, switched));
          const switchedCreate = await createWithQuote(asActor(alice, switched), alice.quote);
          const switchedLatest = await latestResponse(asActor(alice, switched));
          const switchedMissing = await createWithQuote(asActor(alice, switched), {
            ...alice.quote,
            quotePublicId: `qt_missing_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          });
          expectDenied(switchedAttempt, aliceSecrets);
          expectDenied(switchedObligation, aliceSecrets);
          expectDenied(switchedCreate, aliceSecrets);
          expectDenied(switchedLatest, aliceSecrets);
          expect(JSON.stringify(switchedLatest.body)).not.toContain(aliceId);
          expect(switchedCreate.status).toBe(404);
          expect(switchedCreate.status).toBe(switchedMissing.status);
          expect(switchedCreate.body).toEqual(switchedMissing.body);
          expect(await denialSnapshot(fake)).toEqual(afterSwitch);
        },
      );

      it.each(isolationMatrix)(
        "%s %s: foreign customer without a basket cannot create one by submitting another customer's quote",
        async (storeKey, owner) => {
          const fake = newFake();
          const store = storeFor(storeKey);
          setOwner(storeKey, owner);

          const alice = await startCheckout(store);
          const alicePay = await createViaRoute(alice, 2);
          expect(alicePay.status).toBe(200);
          const aliceId = String(alicePay.body.checkout.paymentAttemptPublicId);
          const aliceRow = await loadAttempt(aliceId);
          const aliceSecrets = secretsFrom(alice, alicePay, aliceRow, `pilot-${storeKey}-`);

          const stranger = await signInPilotCustomer(store);
          const strangerActor = { ...alice, request: stranger.request };
          expect(
            await db
              .select({ id: storefrontCustomerBaskets.id })
              .from(storefrontCustomerBaskets)
              .where(eq(storefrontCustomerBaskets.customerUserId, stranger.userId)),
          ).toEqual([]);

          const beforeDenial = await denialSnapshot(fake);
          const missingQuote = {
            ...alice.quote,
            quotePublicId: `qt_missing_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          };
          const stolenCreate = await createWithQuote(strangerActor, alice.quote);
          const missingCreate = await createWithQuote(strangerActor, missingQuote);
          const stolenAttempt = await attemptResponse(strangerActor, aliceId);
          const stolenLatest = await latestResponse(strangerActor);
          const stolenObligation = await obligationResponse(strangerActor);

          expectDenied(stolenCreate, aliceSecrets);
          expectDenied(missingCreate, aliceSecrets);
          expectDenied(stolenAttempt, aliceSecrets);
          expectDenied(stolenLatest, aliceSecrets);
          expectDenied(stolenObligation, aliceSecrets);
          expect(stolenCreate.status).toBe(404);
          expect(stolenCreate.status).toBe(missingCreate.status);
          expect(stolenCreate.body).toEqual(missingCreate.body);
          expect(await denialSnapshot(fake)).toEqual(beforeDenial);
          expect(
            await db
              .select({ id: storefrontCustomerBaskets.id })
              .from(storefrontCustomerBaskets)
              .where(eq(storefrontCustomerBaskets.customerUserId, stranger.userId)),
          ).toEqual([]);
        },
      );

      it.each(isolationMatrix)(
        "%s %s: foreign customer needing menu rebinding cannot mutate their basket by submitting another customer's quote",
        async (storeKey, owner) => {
          const fake = newFake();
          const store = storeFor(storeKey);
          setOwner(storeKey, owner);

          const alice = await startCheckout(store);
          const peer = await startCheckout(store);
          const alicePay = await createViaRoute(alice, 2);
          expect(alicePay.status).toBe(200);
          const aliceId = String(alicePay.body.checkout.paymentAttemptPublicId);
          const aliceRow = await loadAttempt(aliceId);
          const aliceSecrets = secretsFrom(alice, alicePay, aliceRow, `pilot-${storeKey}-`);

          const rebound = await pointBasketAtOtherMenu(peer.quote.basketPublicId, store);
          const beforeDenial = await denialSnapshot(fake);
          const missingQuote = {
            ...alice.quote,
            quotePublicId: `qt_missing_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          };
          const stolenCreate = await createWithQuote(asActor(alice, peer), alice.quote);
          const missingCreate = await createWithQuote(asActor(alice, peer), missingQuote);
          const stolenAttempt = await attemptResponse(asActor(alice, peer), aliceId);
          const stolenLatest = await latestResponse(asActor(alice, peer));
          const stolenObligation = await obligationResponse(asActor(alice, peer));

          expectDenied(stolenCreate, aliceSecrets);
          expectDenied(missingCreate, aliceSecrets);
          expectDenied(stolenAttempt, aliceSecrets);
          expectDenied(stolenLatest, aliceSecrets);
          expectDenied(stolenObligation, aliceSecrets);
          expect(stolenCreate.status).toBe(404);
          expect(stolenCreate.status).toBe(missingCreate.status);
          expect(stolenCreate.body).toEqual(missingCreate.body);
          expect(await denialSnapshot(fake)).toEqual(beforeDenial);

          const [peerBasket] = await db
            .select({
              menuId: storefrontCustomerBaskets.menuId,
              version: storefrontCustomerBaskets.version,
            })
            .from(storefrontCustomerBaskets)
            .where(eq(storefrontCustomerBaskets.id, rebound.basketId))
            .limit(1);
          expect(peerBasket.menuId).toBe(rebound.staleMenuId);
          expect(peerBasket.menuId).not.toBe(rebound.originalMenuId);
        },
      );
    });
  });

  describe("QOS-246 versioned payment routing", () => {
    const adoption = {
      ...routeExample, applicationId: TEST_PAYMENTS_API_CONFIG.applicationId,
      quotes: { ...routeExample.quotes, merchantId: EVENT_MERCHANT_IDS.quotes, merchantReference: "quotes-sandbox" },
      azur: { ...routeExample.azur, merchantId: EVENT_MERCHANT_IDS.azur, merchantReference: "azur-sandbox" },
    };
    const source = {
      ...PILOT_ENV, PAYMENTS_PILOT_QUOTES_ENABLED: "true", PAYMENTS_PILOT_AZUR_ENABLED: "true",
      PAYMENTS_QUOTES_CANCEL_URL: adoption.quotes.cancelUrl,
      PAYMENTS_AZUR_RETURN_URL: adoption.azur.returnUrl, PAYMENTS_AZUR_CANCEL_URL: adoption.azur.cancelUrl,
      STRIPE_CHECKOUT_SUCCESS_URL: adoption.quotes.returnUrl + "?session_id={CHECKOUT_SESSION_ID}",
      STRIPE_CHECKOUT_CANCEL_URL: adoption.quotes.cancelUrl,
    };
    const publish = async (request: unknown) => {
      const preview = await migratePilotRoutes(db, request, source);
      expect(preview.stores.flatMap(store => store.issues)).toEqual([]);
      return migratePilotRoutes(db, request, source, { digest: preview.digest!, actor: "test-operator" });
    };
    const settings = (store: SeededStore) => resolvePublicStorefrontPaymentSettings(db, store.storefrontPublicId, "1");
    let storefrontId: string;
    let previous: Awaited<ReturnType<typeof startServicePayment>>;

    beforeAll(async () => {
      for (const store of [quotes, azur]) {
        await registerStorefrontDomain(db, store.tenantId, store.storefrontPublicId, {
          hostname: new URL(adoption[store.key as PaymentsMerchantKey].returnUrl).hostname,
          domainType: "platform_subdomain", lifecycleStatus: "active", verificationStatus: "verified",
        });
      }
      const [store] = await db.select().from(storefronts).where(eq(storefronts.publicId, quotes.storefrontPublicId));
      storefrontId = store.id;
      const preview = await migratePilotRoutes(db, adoption, source);
      expect(preview.stores[0].issues).toEqual(["missing loc_quotes_al_ain_zoo", "missing loc_quotes_hct"]);
      expect(preview.digest).toBeNull();
      await expect(migratePilotRoutes(db, adoption, source, { digest: "0".repeat(64), actor: "test" }))
        .rejects.toThrow(/blocked/i);
      expect(await db.select().from(storefrontPaymentMerchants)).toHaveLength(0);
      for (const branch of quotesLocationFixtures.filter(b => b.publicId !== quotes.locationPublicId)) {
        const [location] = await db.insert(locations).values({
          tenantId: store.tenantId, brandId: store.brandId, publicId: branch.publicId,
          name: branch.name, slug: branch.slug, timezone: branch.timezone,
        }).returning();
        await db.insert(storefrontLocations).values({ tenantId: store.tenantId, storefrontId, locationId: location.id });
      }
      previous = await startServicePayment(quotes, newFake());
      const proposal = await migratePilotRoutes(db, adoption, source);
      expect(proposal.counts).toEqual({ stores: 2, branches: 4, proposed: 2, written: 0 });
      expect(JSON.stringify(proposal)).not.toContain(adoption.azur.providerAccountId);
      expect(await db.select().from(storefrontPaymentRoutes)).toHaveLength(0);
      const changed = { ...adoption, azur: { ...adoption.azur, bindingVersion: 5 } };
      await expect(migratePilotRoutes(db, changed, source, { digest: proposal.digest!, actor: "test" }))
        .rejects.toThrow(/stale/);
      expect(await db.select().from(storefrontPaymentMerchants)).toHaveLength(0);
      expect((await publish(adoption)).counts.written).toBe(2);
      expect((await publish(adoption)).counts.written).toBe(0);
      await db.insert(storefrontPaymentSettings).values({
        tenantId: quotes.tenantId, storefrontId, state: "published", configVersion: 3,
        savedBySubject: "test", publishedBySubject: "test", publishedAt: new Date(), settings: defaultTenantPaymentSettings(),
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it("preserves old attempts and scopes the read-only directory and immutable publications", async () => {
      expect(await loadAttempt(previous.row.publicId)).toEqual(previous.row);
      expect(previous.row.paymentRouteId).toBeNull();
      await db.transaction(async tx => {
        await tx.execute(sql`set local role qos_app`);
        await setTenantContext(tx, quotes.tenantId);
        expect((await tx.select().from(storefrontPaymentMerchants)).map(r => r.merchantKey)).toEqual(["quotes"]);
        expect(await tx.select().from(storefrontPaymentRoutes)).toHaveLength(1);
        const [privileges] = await tx.execute(sql`
          select has_table_privilege('qos.storefront_payment_routes', 'INSERT, UPDATE, DELETE') as writable`);
        expect(privileges.writable).toBe(false);
        const [dest] = await tx.execute(sql`select * from qos.resolve_payment_merchant(
          ${adoption.applicationId}::uuid, ${adoption.azur.merchantId}::uuid)`);
        expect(dest.tenant_id).toBe(azur.tenantId);
      });
      await expect(db.update(storefrontPaymentRoutes).set({ bindingVersion: 99 })).rejects.toThrow();
      await expect(db.delete(storefrontPaymentMerchants)).rejects.toThrow();
      const publicSettings = await settings(quotes);
      expect(findPublicPaymentSettingsLeaks(publicSettings)).toEqual([]);
      expect(publicSettings.locations).toHaveLength(3);
      expect(publicSettings.locations.every(l => l.checkoutAvailable && l.processingOwner === "payments_service")).toBe(true);
    });

    it("rejects foreign merchant, owner, account, capability and redirect drift with zero writes", async () => {
      const checks = [
        { ...adoption.azur, merchantReference: "different" },
        { ...adoption.azur, providerAccountId: randomUUID() },
        { ...adoption.azur, currencies: ["USD"] }, { ...adoption.azur, methods: [] },
        { ...adoption.azur, returnUrl: adoption.quotes.returnUrl },
        { ...adoption.azur, cancelUrl: adoption.azur.cancelUrl + "#fragment" },
      ];
      for (const candidate of checks) {
        const plan = await migratePilotRoutes(db, { ...adoption, azur: candidate }, source);
        expect(plan).toMatchObject({ ready: false, digest: null, counts: { written: 0 } });
      }
      expect((await migratePilotRoutes(db, adoption, { ...source, PAYMENTS_PILOT_QUOTES_ENABLED: "false" })).ready)
        .toBe(false);
      expect(await db.select().from(storefrontPaymentRoutes)).toHaveLength(2);
    });

    it("rejects a now unlisted branch and a disabled host before either provider call", async () => {
      const fake = newFake();
      const count = stripeMocks.sessions.length;
      const checkout = await startCheckout(quotes);
      const [location] = await db.select().from(locations).where(eq(locations.publicId, quotes.locationPublicId));
      await db.update(locations).set({ status: "suspended" }).where(eq(locations.id, location.id));
      try {
        expect((await settings(quotes)).locations.find(l => l.locationPublicId === quotes.locationPublicId))
          .toMatchObject({ checkoutAvailable: false });
        await expect(pay(checkout, randomUUID(), paymentsClient(fake))).rejects.toThrow();
      } finally {
        await db.update(locations).set({ status: "active" }).where(eq(locations.id, location.id));
      }
      const host = eq(storefrontDomains.hostname, "quotes.dev.qosapp.com");
      await db.update(storefrontDomains).set({ lifecycleStatus: "inactive" }).where(host);
      try {
        expect((await settings(quotes)).locations.every(l => !l.checkoutAvailable)).toBe(true);
        await expect(pay(checkout, randomUUID(), paymentsClient(fake))).rejects.toMatchObject({ statusCode: 503 });
      } finally {
        await db.update(storefrontDomains).set({ lifecycleStatus: "active" }).where(host);
      }
      expect(fake.requests).toHaveLength(0);
      expect(stripeMocks.sessions).toHaveLength(count);
    });

    it("keeps the merchant and event identity through early delivery, timeout, retry and duplicate", async () => {
      const eventId = randomUUID();
      const occurredAt = new Date().toISOString();
      let earlyStatus = 0;
      const redeliver = (paymentId: string) => deliverEvent("quotes", { paymentId, eventId, occurredAt, status: "succeeded" });
      const fake = newFake({ onCreate: async intent => {
        fake.setStatus(intent.id, "succeeded");
        earlyStatus = (await redeliver(intent.id)).status;
        fake.setReadBehaviour("timeout");
      } });
      const staleMerchant = randomUUID();
      vi.stubEnv("PAYMENTS_QUOTES_EVENT_MERCHANT_ID", staleMerchant);
      vi.stubEnv("PAYMENTS_QUOTES_MERCHANT_REFERENCE", "other-store");
      const { row } = await startServicePayment(quotes, fake);
      expect(row).toMatchObject({
        configVersion: 3, providerAccountId: adoption.quotes.providerAccountId,
        paymentsMerchantReference: "quotes-sandbox", status: "pending",
      });
      expect(earlyStatus).toBe(503);
      expect((await redeliver(row.paymentsPaymentId!)).status).toBe(503);
      expect((await deliverEvent("quotes", {
        merchantId: staleMerchant, paymentId: row.paymentsPaymentId!, status: "succeeded",
      })).status).toBe(403);
      expect((await deliverEvent("azur", { paymentId: row.paymentsPaymentId!, status: "succeeded" })).status).toBe(503);
      expect((await loadAttempt(row.publicId)).status).toBe("pending");
      fake.setReadBehaviour("ok");
      expect((await redeliver(row.paymentsPaymentId!)).body.outcome).toBe("applied");
      expect((await redeliver(row.paymentsPaymentId!)).body.outcome).toBe("duplicate");
      expect((await loadAttempt(row.publicId)).status).toBe("succeeded");
    });

    it("does not replay a lost create against a changed application, then recovers the original key", async () => {
      const fake = newFake();
      fake.queueCreate("timeout_after_accept");
      const { checkout, row } = await startServicePayment(quotes, fake);
      expect(row.status).toBe("unknown");
      const retry = () => pay(checkout, randomUUID(), paymentsClient(fake));
      vi.stubEnv("PAYMENTS_SERVICE_APPLICATION_ID", randomUUID());
      expect((await settings(quotes)).locations.every(l => !l.checkoutAvailable)).toBe(true);
      expect((await retry()).paymentAttemptPublicId).toBe(row.publicId);
      expect(fake.requests.filter(r => r.method === "POST")).toHaveLength(1);
      vi.stubEnv("PAYMENTS_SERVICE_APPLICATION_ID", TEST_PAYMENTS_API_CONFIG.applicationId);
      expect((await retry()).paymentAttemptPublicId).toBe(row.publicId);
      expect(fake.requests.filter(r => r.method === "POST").map(r => r.headers["idempotency-key"]))
        .toEqual([row.paymentsIdempotencyKey, row.paymentsIdempotencyKey]);
      expect(fake.intents.size).toBe(1);
    });

    it("never trusts a different host accepted by the application-wide allowlist", async () => {
      const fake = newFake();
      vi.stubEnv("PAYMENTS_SERVICE_ALLOWED_REDIRECT_HOSTS", "checkout.stripe.com,pay.example.test");
      fake.queueCreate("foreign_redirect");
      const checkout = await startCheckout(quotes);
      const response = await pay(checkout, randomUUID());
      expect(response.status).toBe("unknown");
      expect(response.handoff.url).toBe(adoption.quotes.returnUrl);
      expect(fake.intents.size).toBe(1);
    });

    it.each(["quotes", "azur"] as const)("rolls back only %s while recovery and refund retain the original payment", async key => {
      const store = key === "quotes" ? quotes : azur;
      const other = store === quotes ? azur : quotes;
      const fake = newFake();
      const { row, checkout, operationId } = await startServicePayment(store, fake);
      expect(row.providerAccountId).toBe(adoption[key].providerAccountId);
      expect(fake.requests.find(request => request.path === "/v1/payment-intents")?.body).toMatchObject({
        merchant_id: adoption[key].merchantReference,
        expected_publication: {
          application_id: adoption.applicationId, merchant_id: adoption[key].merchantId,
          binding_id: adoption[key].bindingId, config_version: adoption[key].bindingVersion,
          provider_account_id: adoption[key].providerAccountId, destination_id: adoption[key].destinationId,
          endpoint_url: adoption[key].inboxUrl, success_url: adoption[key].returnUrl, cancel_url: adoption[key].cancelUrl,
          methods: adoption[key].methods, currencies: adoption[key].currencies,
          operations: adoption[key].operations, capabilities: adoption[key].capabilities, mode: "sandbox",
        },
      });
      const rollback = { action: "switch", store: key, owner: "legacy_qos" };
      expect((await publish(rollback)).counts.written).toBe(1);
      try {
        expect((await publish(rollback)).counts.written).toBe(0);
        expect((await settings(store)).locations.every(l => !l.checkoutAvailable && l.processingOwner === "legacy_qos"))
          .toBe(true);
        await expect(pay(await startCheckout(store), randomUUID(), paymentsClient(fake))).rejects.toMatchObject({ statusCode: 503 });
        vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_" + randomUUID());
        vi.stubEnv("STRIPE_WEBHOOK_SECRET", randomUUID());
        vi.spyOn(stripeProvider, "createStripeCheckoutSession").mockResolvedValue(sandboxSession("cs_test_" + randomUUID()));
        expect((await settings(store)).locations.every(l => l.checkoutAvailable)).toBe(true);
        expect((await pay(checkout, operationId, paymentsClient(fake))).paymentAttemptPublicId).toBe(row.publicId);
        expect((await pay(checkout, randomUUID(), paymentsClient(fake))).paymentAttemptPublicId).toBe(row.publicId);
        expect(fake.intents.size).toBe(1);
        const legacy = await pay(await startCheckout(store), randomUUID(), paymentsClient(fake));
        const legacyRow = await loadAttempt(legacy.paymentAttemptPublicId);
        expect(legacyRow).toMatchObject({
          processingOwner: "legacy_qos", providerAccountId: null,
          returnUrl: adoption[key].returnUrl + "?session_id={CHECKOUT_SESSION_ID}", cancelUrl: adoption[key].cancelUrl,
        });
        const control = await pay(await startCheckout(other), randomUUID(), paymentsClient(fake));
        expect(control.processingOwner).toBe("payments_service");
        expect((await paymentsStatusEvent(key, row.paymentsPaymentId!, "succeeded")).body.outcome).toBe("applied");
        const refund = () => requestCheckoutPaymentRefund(db, {
          tenantId: store.tenantId, actorSubject: store.adminSubject, paymentAttemptPublicId: row.publicId,
          body: { operationId: "route-refund-" + key, amountMinor: 1000 },
        }, { paymentsClient: paymentsClient(fake) });
        expect(await refund()).toMatchObject({ processingOwner: "payments_service", status: "submitted" });
        await refund();
        expect(fake.requests.filter(r => r.path.endsWith("/refunds")).map(r => r.path))
          .toEqual(["/v1/payment-intents/" + row.paymentsPaymentId + "/refunds"]);
        const final = await loadAttempt(row.publicId);
        expect(final.paymentRouteId).toBe(row.paymentRouteId);
        expect(final.providerAccountId).toBe(row.providerAccountId);
        await expect(db.update(storefrontCheckoutPaymentAttempts).set({ configVersion: 101 })
          .where(eq(storefrontCheckoutPaymentAttempts.id, row.id))).rejects.toThrow();
      } finally {
        await publish({ ...rollback, owner: "payments_service" });
      }
    }, 20_000);
  });
});
