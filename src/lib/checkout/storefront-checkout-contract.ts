import type { CheckoutPaymentAttemptResponse } from "@/lib/checkout/checkout-payment-contract";
import { CheckoutPaymentError } from "@/lib/checkout/checkout-payment-attempt";
import { buildOutcomeMessaging } from "@/lib/checkout/checkout-payment-outcome";
import type {
  CheckoutPaymentOutcomeMessaging,
  CheckoutPaymentOutcomeResponse,
  CheckoutPaymentOutcomeStatus,
} from "@/lib/checkout/checkout-payment-outcome-contract";
import {
  PUBLIC_CHECKOUT_POLLING,
  type ProcessingOwner,
  type PublicCheckoutPolling,
} from "@/lib/payments-settings/contract";
import { isTerminalCheckoutStatus } from "@/lib/payments-service/state";

/**
 * Version 2 of the public checkout routes. Version 1 responses are unchanged;
 * a client opts in with `contractVersion=2` and reads `checkout` instead of
 * `paymentAttempt` or `outcome`. `paymentAttemptPublicId` is the QOS attempt
 * ID (`qos_attempt_id`); the business key sent to Payments is derived from it.
 */
export const STOREFRONT_CHECKOUT_CONTRACT_VERSION = 2;

export const SUPPORTED_CHECKOUT_CONTRACT_VERSIONS = [1, STOREFRONT_CHECKOUT_CONTRACT_VERSION] as const;
export type SupportedCheckoutContractVersion = (typeof SUPPORTED_CHECKOUT_CONTRACT_VERSIONS)[number];

export type StorefrontCheckoutNextAction =
  /** Send the browser to the provider's hosted page. Only on the create response that opened it. */
  | { type: "redirect"; url: string; isLabelledFixture: boolean }
  /** The outcome is not final yet. Read `links.status` again after `afterMs`. */
  | { type: "poll"; afterMs: number }
  /** The status is final. Show `messaging`; stop polling. */
  | { type: "show_result" };

export type StorefrontCheckoutAttempt = {
  contractVersion: typeof STOREFRONT_CHECKOUT_CONTRACT_VERSION;
  paymentAttemptPublicId: string;
  quotePublicId: string;
  status: CheckoutPaymentOutcomeStatus;
  isTerminal: boolean;
  isTest: true;
  processingOwner: ProcessingOwner;
  totalMinor: number;
  currency: "AED";
  nextAction: StorefrontCheckoutNextAction;
  links: {
    status: string;
    return: string;
  };
  polling: PublicCheckoutPolling;
  messaging: CheckoutPaymentOutcomeMessaging;
  receipt?: Pick<CheckoutPaymentOutcomeResponse, "lines" | "fees" | "discountMinor" | "vatMinor">;
};

export type CheckoutLinkContext = {
  storefrontPublicId: string;
  locationPublicId: string;
};

/**
 * Fields a version 2 create request must not send. They are decided by the
 * server from the tenant, storefront and branch; a client cannot point an
 * attempt at another tenant's merchant or return URL.
 */
const V2_SERVER_OWNED_FIELDS = [
  "tenantId",
  "tenantPublicId",
  "merchantId",
  "merchantReference",
  "applicationId",
  "processingOwner",
  "configVersion",
  "environment",
  "returnUrl",
  "cancelUrl",
] as const;

export function parseSupportedCheckoutContractVersion(
  value: string | null,
  contractName: "checkout payment" | "checkout payment outcome" | "checkout payment obligation",
  makeError: (message: string, statusCode: number) => Error,
): SupportedCheckoutContractVersion {
  if (value === null || value.trim() === "") {
    throw makeError("contractVersion query parameter is required.", 400);
  }

  const parsed = Number(value);
  if (!SUPPORTED_CHECKOUT_CONTRACT_VERSIONS.includes(parsed as SupportedCheckoutContractVersion)) {
    throw makeError(`Unsupported ${contractName} contract version ${parsed}.`, 406);
  }

  return parsed as SupportedCheckoutContractVersion;
}

export function assertNoServerOwnedCheckoutFields(body: Record<string, unknown>) {
  for (const field of V2_SERVER_OWNED_FIELDS) {
    if (field in body && body[field] !== undefined) {
      throw new CheckoutPaymentError(
        `${field} is server-authoritative and must not be supplied by the client.`,
        400,
        field,
      );
    }
  }
}

function buildLinks(paymentAttemptPublicId: string, context: CheckoutLinkContext) {
  const query = new URLSearchParams({
    contractVersion: String(STOREFRONT_CHECKOUT_CONTRACT_VERSION),
    storefrontPublicId: context.storefrontPublicId,
    locationPublicId: context.locationPublicId,
  }).toString();

  return {
    status: `/api/public/checkout/payment-attempts/${encodeURIComponent(paymentAttemptPublicId)}?${query}`,
    return: `/api/public/checkout/payment-returns/latest?${query}`,
  };
}

function polling(): PublicCheckoutPolling {
  return {
    ...PUBLIC_CHECKOUT_POLLING,
    retryOnHttpStatuses: [...PUBLIC_CHECKOUT_POLLING.retryOnHttpStatuses],
  };
}

function nextActionForStatus(status: CheckoutPaymentOutcomeStatus): StorefrontCheckoutNextAction {
  return isTerminalCheckoutStatus(status)
    ? { type: "show_result" }
    : { type: "poll", afterMs: PUBLIC_CHECKOUT_POLLING.initialDelayMs };
}

/** Create and resume: the same QOS attempt is returned for a retried quote. */
export function toStorefrontCheckoutAttemptFromCreate(
  response: CheckoutPaymentAttemptResponse,
  context: CheckoutLinkContext,
): StorefrontCheckoutAttempt & Pick<CheckoutPaymentAttemptResponse, "providerMode" | "quoteVersion"> {
  const nextAction: StorefrontCheckoutNextAction =
    response.status === "provider_handoff"
      ? {
          type: "redirect",
          url: response.handoff.url,
          isLabelledFixture: response.handoff.isLabelledFixture,
        }
      : nextActionForStatus(response.status);

  return {
    contractVersion: STOREFRONT_CHECKOUT_CONTRACT_VERSION,
    paymentAttemptPublicId: response.paymentAttemptPublicId,
    quotePublicId: response.quotePublicId,
    quoteVersion: response.quoteVersion,
    providerMode: response.providerMode,
    status: response.status,
    isTerminal: false,
    isTest: true,
    processingOwner: response.processingOwner ?? "legacy_qos",
    totalMinor: response.totalMinor,
    currency: response.currency,
    nextAction,
    links: buildLinks(response.paymentAttemptPublicId, context),
    polling: polling(),
    messaging: buildOutcomeMessaging(response.status),
  };
}

/**
 * Status and return reads. Provider references and diagnostics stay out of
 * this shape. A status read never re-offers the hosted page; pressing pay
 * again (a new create) does, if that page is still open.
 */
export function toStorefrontCheckoutAttemptFromOutcome(
  outcome: CheckoutPaymentOutcomeResponse,
  context: CheckoutLinkContext,
): StorefrontCheckoutAttempt {
  return {
    contractVersion: STOREFRONT_CHECKOUT_CONTRACT_VERSION,
    paymentAttemptPublicId: outcome.paymentAttemptPublicId,
    quotePublicId: outcome.quotePublicId,
    status: outcome.status,
    isTerminal: isTerminalCheckoutStatus(outcome.status),
    isTest: true,
    processingOwner: outcome.processingOwner ?? "legacy_qos",
    totalMinor: outcome.totalMinor,
    currency: outcome.currency,
    nextAction: nextActionForStatus(outcome.status),
    links: buildLinks(outcome.paymentAttemptPublicId, context),
    polling: polling(),
    messaging: outcome.messaging,
    receipt: {
      lines: outcome.lines,
      fees: outcome.fees,
      discountMinor: outcome.discountMinor,
      vatMinor: outcome.vatMinor,
    },
  };
}
