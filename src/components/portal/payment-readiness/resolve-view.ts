import { findPublicPaymentSettingsLeaks } from "@/lib/payments-settings/contract";

import type {
  PaymentReadinessAuthorizedPayload,
  PaymentReadinessPanelProps,
  PaymentReadinessPublicLocation,
  PaymentReadinessSummary,
  PaymentReadinessView,
} from "./types";

const APPROVED_PUBLIC_SUMMARY_KEYS = [
  "storefrontPublicId",
  "registration",
  "environment",
  "isTest",
  "currency",
  "locations",
  "paymentMethods",
  "configVersion",
] as const;

function scopeMatches(props: PaymentReadinessPanelProps, payload: PaymentReadinessAuthorizedPayload) {
  const { selection } = props;
  const { document, publicSummary } = payload;
  return (
    document.scope.tenantPublicId === selection.tenantPublicId &&
    document.scope.storefrontPublicId === selection.storefrontPublicId &&
    publicSummary.storefrontPublicId === selection.storefrontPublicId
  );
}

function approvedPublicLocations(
  locations: PaymentReadinessAuthorizedPayload["publicSummary"]["locations"],
): PaymentReadinessPublicLocation[] {
  return locations.map((location) => ({
    locationPublicId: location.locationPublicId,
    checkoutAvailable: location.checkoutAvailable,
  }));
}

/**
 * Provider readiness requires the operator and the public checkout flags.
 * A published tenant manifest (`state` / `configVersion`) is never enough.
 */
export function isProviderReady(payload: PaymentReadinessAuthorizedPayload): boolean {
  const { document, publicSummary } = payload;
  const operator = document.operator;
  const operatorReady =
    operator.registration === "registered" &&
    operator.configurationComplete &&
    !operator.newCheckoutsBlocked;
  const publicReady = publicSummary.locations.some((location) => location.checkoutAvailable);
  return operatorReady && publicReady;
}

export function toApprovedPublicSummary(payload: PaymentReadinessAuthorizedPayload) {
  const { publicSummary, document } = payload;
  const approved = {
    storefrontPublicId: publicSummary.storefrontPublicId,
    registration: publicSummary.registration,
    environment: publicSummary.environment,
    isTest: publicSummary.isTest,
    currency: publicSummary.currency,
    locations: approvedPublicLocations(publicSummary.locations),
    paymentMethods: publicSummary.paymentMethods,
    configVersion: publicSummary.configVersion,
    branchScope: document.scope.authorizedBranches,
  };
  return approved;
}

export function resolvePaymentReadinessView(props: PaymentReadinessPanelProps): PaymentReadinessView {
  if (props.requestStatus === "loading") {
    return { kind: "loading" };
  }
  if (props.requestStatus === "unauthorized") {
    return { kind: "unauthorized" };
  }
  if (props.requestStatus === "unavailable") {
    return { kind: "unavailable" };
  }
  if (props.requestStatus === "unknown") {
    return { kind: "unknown" };
  }

  const payload = props.payload;
  if (!payload) {
    return { kind: "unknown" };
  }
  if (!scopeMatches(props, payload)) {
    return { kind: "mismatch" };
  }

  const approved = toApprovedPublicSummary(payload);
  const leaks = findPublicPaymentSettingsLeaks({
    storefrontPublicId: approved.storefrontPublicId,
    registration: approved.registration,
    environment: approved.environment,
    isTest: approved.isTest,
    currency: approved.currency,
    locations: approved.locations,
    paymentMethods: approved.paymentMethods,
    configVersion: approved.configVersion,
  });
  if (leaks.length > 0) {
    return { kind: "unavailable" };
  }

  const summary: PaymentReadinessSummary = {
    kind: "summary",
    storefrontPublicId: approved.storefrontPublicId,
    registration: approved.registration,
    branchScope: approved.branchScope,
    locations: approved.locations,
    environment: approved.environment,
    isTest: approved.isTest,
    methods: approved.paymentMethods.available,
    currencyCode: approved.currency.code,
    providerReady: isProviderReady(payload),
    tenantSettingsState: payload.document.state,
    configVersion: approved.configVersion,
    missingConfiguration: [...payload.document.operator.missingConfiguration],
    newCheckoutsBlocked: payload.document.operator.newCheckoutsBlocked,
  };
  return summary;
}

export { APPROVED_PUBLIC_SUMMARY_KEYS };
