import type { CheckoutPaymentAttemptResponse } from "@/lib/checkout/checkout-payment-contract";
import { buildPaymentOutcomeResponse } from "@/lib/checkout/checkout-payment-outcome";
import type { CheckoutPaymentOutcomeStatus } from "@/lib/checkout/checkout-payment-outcome-contract";
import type { CheckoutQuoteResponse } from "@/lib/checkout/checkout-quote-contract";
import {
  toStorefrontCheckoutAttemptFromCreate,
  toStorefrontCheckoutAttemptFromOutcome,
} from "@/lib/checkout/storefront-checkout-contract";
import { UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE } from "@/lib/checkout/storefront-registration";
import type { EnvSource } from "@/lib/env";
import {
  DEFAULT_CONFIG_VERSION,
  defaultTenantPaymentSettings,
  PAYMENT_SETTINGS_SCHEMA_VERSION,
  PUBLIC_CHECKOUT_POLLING,
  toPublicStorefrontPaymentSettings,
  type TenantPaymentSettingsDocument,
} from "@/lib/payments-settings/contract";
import { resolveOperatorPaymentBinding } from "@/lib/payments-settings/operator-binding";

/**
 * Builds the machine-readable examples in fixtures/storefront-payments/v1.
 * Merchant UUIDs, merchant references and Payments API values are
 * placeholders: the real values live only in the API container's settings.
 * The server-wide legacy redirect points at the Quotes storefront, as on the
 * deployed API.
 */
export const FIXTURE_SHARED_ENV: EnvSource = {
  STRIPE_CHECKOUT_SUCCESS_URL: "https://quotes.dev.qosapp.com/checkout/success?session_id={CHECKOUT_SESSION_ID}",
  STRIPE_CHECKOUT_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancelled",
  PAYMENTS_SERVICE_MODE: "sandbox",
  PAYMENTS_SERVICE_BASE_URL: "https://payments.example.test",
  PAYMENTS_SERVICE_TOKEN_SCOPE: "api://payments.example.test/.default",
  PAYMENTS_SERVICE_APPLICATION_ID: "00000000-0000-4000-8000-0000000000a0",
};

export type FixtureStore = {
  key: "quotes" | "azur" | "unregistered";
  description: string;
  tenantPublicId: string;
  storefrontPublicId: string;
  boundLocationPublicIds: string[];
  /** A bound branch the pilot does not cover, or null when every bound branch is covered. */
  unauthorizedLocationPublicId: string | null;
  storeEnv: EnvSource;
  pilotFlag: string | null;
};

export const FIXTURE_STORES: FixtureStore[] = [
  {
    key: "quotes",
    description:
      "Quotes Coffee, HBZ. Registered with Payments; every branch bound to the storefront is authorized.",
    tenantPublicId: "ten_quotes_dev",
    storefrontPublicId: "stf_quotes_e748d7fc",
    boundLocationPublicIds: ["loc_hbz-stadium_a02d8b1b", "loc_quotes_hbz"],
    unauthorizedLocationPublicId: null,
    storeEnv: {
      PAYMENTS_QUOTES_MERCHANT_REFERENCE: "example-quotes-merchant-reference",
      PAYMENTS_QUOTES_EVENT_MERCHANT_ID: "00000000-0000-4000-8000-000000000001",
      PAYMENTS_QUOTES_RETURN_URL: "https://quotes.dev.qosapp.com/checkout/success",
      PAYMENTS_QUOTES_CANCEL_URL: "https://quotes.dev.qosapp.com/checkout/cancelled",
    },
    pilotFlag: "PAYMENTS_PILOT_QUOTES_ENABLED",
  },
  {
    key: "azur",
    description:
      "Azur Café. Registered with Payments; only the Al Warqaa branch is authorized. The second bound branch is an example of one that stays on legacy_qos.",
    tenantPublicId: "ten_azur-caf_4a4b1b59",
    storefrontPublicId: "stf_azur_08f83237",
    boundLocationPublicIds: ["loc_al-warqaa_a8e66638", "loc_example_unauthorized"],
    unauthorizedLocationPublicId: "loc_example_unauthorized",
    storeEnv: {
      PAYMENTS_AZUR_MERCHANT_REFERENCE: "example-azur-merchant-reference",
      PAYMENTS_AZUR_EVENT_MERCHANT_ID: "00000000-0000-4000-8000-000000000002",
      PAYMENTS_AZUR_RETURN_URL: "https://azur.dev.qosapp.com/checkout/success",
      PAYMENTS_AZUR_CANCEL_URL: "https://azur.dev.qosapp.com/checkout/cancelled",
    },
    pilotFlag: "PAYMENTS_PILOT_AZUR_ENABLED",
  },
  {
    key: "unregistered",
    description:
      "An independent storefront with no Payments registration and no approved return or cancel URLs of its own. New checkouts are refused on every path, because the server-wide redirect would send its customers to another store.",
    tenantPublicId: "ten_example_unregistered",
    storefrontPublicId: "stf_example_unregistered",
    boundLocationPublicIds: ["loc_example_main"],
    unauthorizedLocationPublicId: null,
    storeEnv: {},
    pilotFlag: null,
  },
];

const EXAMPLE_ATTEMPT_ID = "pa_0123456789abcdef";

function exampleQuote(): CheckoutQuoteResponse {
  return {
    contractVersion: 1,
    quotePublicId: "qt_example",
    version: 1,
    expiresAt: "2026-12-09T07:00:00.000Z",
    isTest: true,
    basketPublicId: "bkt_example",
    basketVersion: 2,
    pricingPolicyVersion: 1,
    locale: "en",
    currency: "AED",
    lines: [
      {
        linePublicId: "bln_example",
        productPublicId: "prd_example",
        displayNameEn: "Flat white",
        displayNameAr: "فلات وايت",
        quantity: 2,
        unitPrice: { amountMinor: 1800, currency: "AED" },
        lineTotalMinor: 3600,
      },
    ],
    merchandiseSubtotalMinor: 3600,
    discountMinor: 0,
    fees: [],
    vatMinor: 0,
    totalMinor: 3600,
  };
}

function exampleCreateResponse(owner: "legacy_qos" | "payments_service"): CheckoutPaymentAttemptResponse {
  return {
    contractVersion: 1,
    paymentAttemptPublicId: EXAMPLE_ATTEMPT_ID,
    status: "provider_handoff",
    quotePublicId: "qt_example",
    quoteVersion: 1,
    totalMinor: 3600,
    currency: "AED",
    isTest: true,
    provider: "stripe",
    providerMode: "sandbox",
    processingOwner: owner,
    handoff: {
      kind: "hosted_checkout_url",
      url: "https://checkout.stripe.com/c/pay/cs_test_example",
      sessionId: owner === "payments_service" ? EXAMPLE_ATTEMPT_ID : "cs_test_example",
      isLabelledFixture: false,
    },
  };
}

function exampleOutcome(owner: "legacy_qos" | "payments_service", status: CheckoutPaymentOutcomeStatus) {
  return buildPaymentOutcomeResponse({
    paymentAttemptPublicId: EXAMPLE_ATTEMPT_ID,
    status,
    providerMode: "sandbox",
    quote: exampleQuote(),
    processingOwner: owner,
  });
}

function storeDocument(store: FixtureStore, pilotOn: boolean): TenantPaymentSettingsDocument {
  const env: EnvSource = {
    ...FIXTURE_SHARED_ENV,
    ...store.storeEnv,
    ...(store.pilotFlag && pilotOn ? { [store.pilotFlag]: "true" } : {}),
  };
  const binding = resolveOperatorPaymentBinding(store, env);
  return {
    schemaVersion: PAYMENT_SETTINGS_SCHEMA_VERSION,
    configVersion: DEFAULT_CONFIG_VERSION,
    state: "default",
    scope: binding.scope,
    operator: binding.operator,
    tenant: defaultTenantPaymentSettings(),
  };
}

export function buildStoreFixture(store: FixtureStore) {
  const pilotOn = storeDocument(store, true);
  const pilotOff = storeDocument(store, false);
  const context = { boundLocationPublicIds: store.boundLocationPublicIds, theme: null };
  const checkoutLocation = store.boundLocationPublicIds[0];
  const linkContext = { storefrontPublicId: store.storefrontPublicId, locationPublicId: checkoutLocation };
  const owner = pilotOn.operator.processingOwner;

  return {
    $comment:
      "Generated by src/lib/payments-settings/fixture-builder.ts; checked by fixtures.test.ts. Identifiers marked example and every UUID are placeholders.",
    fixtureVersion: 1,
    store: store.key,
    description: store.description,
    settingsInputs: {
      env: { ...FIXTURE_SHARED_ENV, ...store.storeEnv },
      pilotFlag: store.pilotFlag,
    },
    tenantAdmin: {
      read: {
        path: `/api/tenants/{tenantId}/storefronts/${store.storefrontPublicId}/payment-settings`,
        current: pilotOn,
      },
      saveDraft: {
        method: "PUT",
        path: `/api/tenants/{tenantId}/storefronts/${store.storefrontPublicId}/payment-settings/draft`,
        body: {
          expectedDraftRevision: 0,
          tenant: {
            ...defaultTenantPaymentSettings(),
            checkoutCopy: {
              overrides: { "action.continueToPayment": { en: "Continue to secure payment" } },
            },
            branding: { cornerRadius: "large" },
          },
        },
      },
      publish: {
        method: "POST",
        path: `/api/tenants/{tenantId}/storefronts/${store.storefrontPublicId}/payment-settings/publish`,
        body: { expectedConfigVersion: 1, expectedDraftRevision: 1 },
      },
    },
    public: {
      path: `/api/public/storefronts/${store.storefrontPublicId}/payment-settings?contractVersion=1`,
      withPaymentsService: toPublicStorefrontPaymentSettings(pilotOn, context),
      rolledBackToLegacy: toPublicStorefrontPaymentSettings(pilotOff, context),
    },
    checkout: pilotOn.operator.newCheckoutsBlocked
      ? {
          createRequest: createRequest(store, checkoutLocation),
          blocked: {
            httpStatus: 403,
            body: { error: UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE, field: "storefrontPublicId" },
            copyKey: "error.storefrontNotRegistered",
            appliesTo: ["contractVersion 1", "contractVersion 2", "legacy_qos", "payments_service"],
          },
        }
      : {
          createRequest: createRequest(store, checkoutLocation),
          v1: {
            create: { paymentAttempt: exampleCreateResponse(owner) },
            status: { outcome: exampleOutcome(owner, "pending") },
          },
          v2: {
            create: { checkout: toStorefrontCheckoutAttemptFromCreate(exampleCreateResponse(owner), linkContext) },
            statusPending: {
              checkout: toStorefrontCheckoutAttemptFromOutcome(exampleOutcome(owner, "pending"), linkContext),
            },
            statusSucceeded: {
              checkout: toStorefrontCheckoutAttemptFromOutcome(exampleOutcome(owner, "succeeded"), linkContext),
            },
          },
        },
  };
}

function createRequest(store: FixtureStore, checkoutLocation: string) {
  return {
    method: "POST",
    path: `/api/public/checkout/payment-attempts?contractVersion={1|2}&storefrontPublicId=${store.storefrontPublicId}&locationPublicId=${checkoutLocation}`,
    body: {
      operationId: "op_example",
      quotePublicId: "qt_example",
      expectedQuoteVersion: 1,
      returnPath: "/checkout/success",
      cancelPath: "/checkout/cancelled",
    },
  };
}

/**
 * What a storefront sees while QOS waits for a verified Payments read. These
 * match the single signed inbox on main: an early event is saved and answered
 * 503, a verification timeout is 503, the redelivery after linking applies
 * once with 200 and later duplicates return 200 `duplicate`.
 */
export function buildPollingSemanticsFixture() {
  return {
    $comment: "Generated by src/lib/payments-settings/fixture-builder.ts; checked by fixtures.test.ts.",
    fixtureVersion: 1,
    polling: PUBLIC_CHECKOUT_POLLING,
    pollWhileStatusIn: ["pending", "provider_handoff", "unknown"],
    stopWhenStatusIn: ["succeeded", "failed", "cancelled", "expired"],
    afterMaxDuration:
      "Stop automatic polling and show the status.unknown copy with a manual refresh. The attempt is not failed: QOS keeps settling it from Payments events and later reads.",
    cases: [
      {
        case: "event_before_payment_id_linked",
        inbox: { httpStatus: 503, eventRecordedAs: "received", applied: false },
        customerRead: { httpStatus: 200, statusUnchanged: true, nextAction: "poll" },
      },
      {
        case: "verification_read_timeout",
        inbox: { httpStatus: 503, eventRecordedAs: "received", applied: false },
        customerRead: { httpStatus: 200, statusUnchanged: true, nextAction: "poll" },
      },
      {
        case: "redelivery_after_link",
        inbox: { httpStatus: 200, outcome: "applied", applied: true },
        customerRead: { httpStatus: 200, statusFromVerifiedRead: true, nextAction: "show_result when terminal" },
      },
      {
        case: "duplicate_after_applied",
        inbox: { httpStatus: 200, outcome: "duplicate", applied: false },
        customerRead: { httpStatus: 200, statusUnchanged: true, nextAction: "unchanged" },
      },
      {
        case: "customer_read_while_unconfirmed",
        inbox: null,
        customerRead: {
          httpStatus: 200,
          note: "Each read asks Payments for the status while the event is pending; a failed or slow read leaves the status unchanged.",
          nextAction: "poll",
        },
      },
      {
        case: "create_rejected_storefront_not_registered",
        inbox: null,
        customerRead: {
          httpStatus: 403,
          copyKey: "error.storefrontNotRegistered",
          nextAction: "none; do not retry until the storefront is registered",
        },
      },
      {
        case: "create_rejected_new_checkouts_disabled",
        inbox: null,
        customerRead: {
          httpStatus: 503,
          copyKey: "error.paymentsUnavailable",
          nextAction: "none; offer action.retry later",
        },
      },
    ],
  };
}
