import { QOS_STATES } from "@/components/qos-states";
import { STAFF_UI_COPY, type StaffLocale } from "@/lib/staff/locale";

/**
 * English panel chrome that is not in staff copy, checkout copy, or QOS_STATES.
 * Do not invent Arabic for these; keep English under `dir="rtl"` with lang="en".
 */
export const PAYMENT_READINESS_TRANSLATION_GAPS = [
  "Payment readiness",
  "Available methods",
  "Store data does not match the selected store.",
  "Payments",
  "Configured in QOS",
  "Provider access not verified",
  "Confirm provider authorization in the provider dashboard. Confirm delivery evidence in Payments Studio Event Monitor.",
  "Provider access not verified. Payments readiness is unconfirmed. Review the connection details for this store.",
  "Payments not ready",
  "Legacy checkout",
  "Legacy checkout available",
  "Not an authorized branch",
  "Merchant reference is missing.",
  "Merchant id is missing.",
  "Return URL is missing.",
  "Cancel URL is missing.",
  "Payments service connection is missing.",
  "Return and cancel URLs must share the storefront origin.",
  "A required payment setting is missing.",
] as const;

/** Approved checkout error (contract `error.paymentsUnavailable`). Not imported from the contract module. */
const PAYMENTS_UNAVAILABLE = {
  en: "Payments are temporarily unavailable for this storefront. No payment was taken.",
  ar: "خدمة الدفع غير متاحة مؤقتًا في هذا المتجر. لم يُخصم أي مبلغ.",
} as const;

/** Approved unregistered checkout English (UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE). */
const UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE =
  "Checkout is not available for this storefront yet. No payment was taken.";

const SETTING_NAME = /\b(?:PAYMENTS|STRIPE|CHECKOUT)_[A-Z0-9_*]+\b/;
const SECRETISH = /sk_test_|sk_live_|whsec_|kv-|vault\.azure\.net|@Microsoft\.KeyVault/i;

const NAMED_MISSING_SETTINGS: Array<{ match: RegExp; message: string }> = [
  { match: /MERCHANT_REFERENCE/, message: "Merchant reference is missing." },
  { match: /EVENT_MERCHANT_ID|MERCHANT_ID/, message: "Merchant id is missing." },
  {
    match: /RETURN_URL and .+CANCEL_URL must share the storefront origin/i,
    message: "Return and cancel URLs must share the storefront origin.",
  },
  { match: /RETURN_URL/, message: "Return URL is missing." },
  { match: /CANCEL_URL/, message: "Cancel URL is missing." },
  { match: /PAYMENTS_SERVICE/, message: "Payments service connection is missing." },
];

/** Replace env, vault and secret names with actionable administrator copy. */
export function safeMissingConfigurationMessage(raw: string): string {
  if (SECRETISH.test(raw)) {
    return "A required payment setting is missing.";
  }
  for (const { match, message } of NAMED_MISSING_SETTINGS) {
    if (match.test(raw)) {
      return message;
    }
  }
  if (SETTING_NAME.test(raw)) {
    return "A required payment setting is missing.";
  }
  return raw;
}

export type PaymentReadinessCopy = {
  title: string;
  selectedStore: string;
  branchScope: string;
  sandbox: string;
  availableMethods: string;
  currency: string;
  status: string;
  configurationRequired: string;
  allBranches: string;
  loading: string;
  unauthorizedTitle: string;
  unauthorizedBody: string;
  unknownTitle: string;
  unavailableTitle: string;
  mismatchTitle: string;
  mismatchBody: string;
  checkoutAvailable: string;
  checkoutUnavailable: string;
  unregisteredCheckout: string;
  verified: string;
  published: string;
  draft: string;
  paymentsOwner: string;
  configuredInQos: string;
  providerAccessNotVerified: string;
  nextCheckHint: string;
  paymentsNotReady: string;
  legacyCheckout: string;
  legacyCheckoutAvailable: string;
  unauthorizedBranch: string;
};

export function paymentReadinessCopy(locale: StaffLocale): PaymentReadinessCopy {
  const staff = STAFF_UI_COPY[locale];
  return {
    title: "Payment readiness",
    selectedStore: staff.store,
    branchScope: staff.reviewContextBranches,
    sandbox: staff.development,
    availableMethods: "Available methods",
    currency: staff.reviewContextCurrency,
    status: staff.columnStatus,
    configurationRequired: QOS_STATES.config_required.label,
    allBranches: staff.allBranches,
    loading: staff.loadingWorkspace,
    unauthorizedTitle: staff.noAccessToBusiness,
    unauthorizedBody: staff.noMembershipBody,
    unknownTitle: staff.unableToLoadWorkspace,
    unavailableTitle: locale === "ar" ? PAYMENTS_UNAVAILABLE.ar : PAYMENTS_UNAVAILABLE.en,
    mismatchTitle: QOS_STATES.rejected.label,
    mismatchBody: "Store data does not match the selected store.",
    checkoutAvailable: QOS_STATES.available.label,
    checkoutUnavailable: QOS_STATES.inactive.label,
    unregisteredCheckout: UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE,
    verified: QOS_STATES.verified.label,
    published: QOS_STATES.published.label,
    draft: QOS_STATES.draft.label,
    paymentsOwner: "Payments",
    configuredInQos: "Configured in QOS",
    providerAccessNotVerified: "Provider access not verified",
    nextCheckHint:
      "Confirm provider authorization in the provider dashboard. Confirm delivery evidence in Payments Studio Event Monitor.",
    paymentsNotReady: "Payments not ready",
    legacyCheckout: "Legacy checkout",
    legacyCheckoutAvailable: "Legacy checkout available",
    unauthorizedBranch: "Not an authorized branch",
  };
}
