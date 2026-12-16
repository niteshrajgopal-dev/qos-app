import { QOS_STATES } from "@/components/qos-states";
import { defaultCheckoutCopy } from "@/lib/payments-settings/contract";
import { UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE } from "@/lib/checkout/storefront-registration";
import { STAFF_UI_COPY, type StaffLocale } from "@/lib/staff/locale";

/**
 * English panel chrome that is not in staff copy, checkout copy, or QOS_STATES.
 * Do not invent Arabic for these; keep English under `dir="rtl"`.
 */
export const PAYMENT_READINESS_TRANSLATION_GAPS = [
  "Payment readiness",
  "Available methods",
  "Store data does not match the selected store.",
] as const;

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
};

export function paymentReadinessCopy(locale: StaffLocale): PaymentReadinessCopy {
  const staff = STAFF_UI_COPY[locale];
  const paymentsUnavailable = defaultCheckoutCopy()["error.paymentsUnavailable"];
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
    unavailableTitle: (locale === "ar" ? paymentsUnavailable.ar : paymentsUnavailable.en) ?? paymentsUnavailable.en,
    mismatchTitle: QOS_STATES.rejected.label,
    mismatchBody: "Store data does not match the selected store.",
    checkoutAvailable: QOS_STATES.available.label,
    checkoutUnavailable: QOS_STATES.inactive.label,
    unregisteredCheckout: UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE,
    verified: QOS_STATES.verified.label,
    published: QOS_STATES.published.label,
    draft: QOS_STATES.draft.label,
  };
}
