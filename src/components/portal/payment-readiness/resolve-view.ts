import { safeMissingConfigurationMessage } from "./copy";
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

const FORBIDDEN_PUBLIC_KEY =
  /merchant|provideraccount|application|secret|token|password|vault|credential|signing|apikey|webhook|pilot|missing|bindingkey|tenantid|tenantpublicid|idempotency|operator/i;

const FORBIDDEN_PUBLIC_VALUES: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\b(sk|rk|pk)_(test|live)_/i, label: "Stripe key" },
  { pattern: /\bwhsec_/i, label: "webhook signing secret" },
  { pattern: /\bkv-[a-z0-9-]+\//i, label: "Key Vault reference" },
  { pattern: /@Microsoft\.KeyVault/i, label: "Key Vault reference" },
  { pattern: /vault\.azure\.net/i, label: "Key Vault URI" },
  { pattern: /\b(PAYMENTS|STRIPE|CHECKOUT)_[A-Z0-9_]{3,}\b/, label: "setting name" },
  {
    pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
    label: "internal UUID",
  },
];

export function findApprovedSummaryLeaks(value: unknown, path = "$"): string[] {
  if (typeof value === "string") {
    return FORBIDDEN_PUBLIC_VALUES.filter(({ pattern }) => pattern.test(value)).map(
      ({ label }) => `${path}: ${label}`,
    );
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => findApprovedSummaryLeaks(entry, `${path}[${index}]`));
  }
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, nested]) => [
      ...(FORBIDDEN_PUBLIC_KEY.test(key) ? [`${path}.${key}: operator-only field`] : []),
      ...findApprovedSummaryLeaks(nested, `${path}.${key}`),
    ]);
  }
  return [];
}

export function isBranchAuthorized(
  scope: PaymentReadinessAuthorizedPayload["document"]["scope"],
  locationPublicId: string,
): boolean {
  return (
    scope.authorizedBranches.mode === "any_bound_branch" ||
    scope.authorizedBranches.locationPublicIds.includes(locationPublicId)
  );
}

function scopeMatches(props: PaymentReadinessPanelProps, payload: PaymentReadinessAuthorizedPayload) {
  const { selection } = props;
  const { document, publicSummary } = payload;
  return (
    document.scope.tenantPublicId === selection.tenantPublicId &&
    document.scope.storefrontPublicId === selection.storefrontPublicId &&
    publicSummary.storefrontPublicId === selection.storefrontPublicId
  );
}

function hasAvailablePaymentMethod(payload: PaymentReadinessAuthorizedPayload): boolean {
  return (
    payload.publicSummary.paymentMethods.available.length > 0 &&
    payload.document.tenant.paymentMethods.enabled.length > 0
  );
}

function settingsAreInconsistent(payload: PaymentReadinessAuthorizedPayload): boolean {
  const { document, publicSummary } = payload;
  const operator = document.operator;
  if (operator.registration !== publicSummary.registration) {
    return true;
  }
  if (document.configVersion !== publicSummary.configVersion) {
    return true;
  }
  if (operator.configurationComplete && operator.missingConfiguration.length > 0) {
    return true;
  }
  if (
    !operator.configurationComplete &&
    publicSummary.locations.some(
      (location) => location.processingOwner === "payments_service" && location.checkoutAvailable,
    )
  ) {
    return true;
  }
  if (
    publicSummary.locations.some(
      (location) =>
        location.processingOwner === "payments_service" &&
        !isBranchAuthorized(document.scope, location.locationPublicId),
    )
  ) {
    return true;
  }
  return false;
}

function locationIsPaymentsReady(
  payload: PaymentReadinessAuthorizedPayload,
  location: PaymentReadinessAuthorizedPayload["publicSummary"]["locations"][number],
): boolean {
  if (!isProviderReady(payload)) {
    return false;
  }
  return (
    isBranchAuthorized(payload.document.scope, location.locationPublicId) &&
    location.processingOwner === "payments_service" &&
    location.checkoutAvailable
  );
}

function approvedPublicLocations(
  payload: PaymentReadinessAuthorizedPayload,
): PaymentReadinessPublicLocation[] {
  return payload.publicSummary.locations.map((location) => ({
    locationPublicId: location.locationPublicId,
    processingOwner: location.processingOwner,
    checkoutAvailable: location.checkoutAvailable,
    authorized: isBranchAuthorized(payload.document.scope, location.locationPublicId),
    paymentsReady: locationIsPaymentsReady(payload, location),
  }));
}

/**
 * Local QOS Payments configuration. Legacy checkout availability is a separate
 * signal and must never make this true. A published tenant manifest, saved key,
 * application ID or local preview is never live provider access.
 */
export function isProviderReady(payload: PaymentReadinessAuthorizedPayload): boolean {
  const { document, publicSummary } = payload;
  const operator = document.operator;
  if (settingsAreInconsistent(payload)) {
    return false;
  }
  if (operator.registration !== "registered" || publicSummary.registration !== "registered") {
    return false;
  }
  if (operator.processingOwner !== "payments_service") {
    return false;
  }
  if (!operator.configurationComplete || operator.missingConfiguration.length > 0) {
    return false;
  }
  if (operator.newCheckoutsBlocked) {
    return false;
  }
  if (!hasAvailablePaymentMethod(payload)) {
    return false;
  }
  return publicSummary.locations.some((location) => {
    const authorized = isBranchAuthorized(document.scope, location.locationPublicId);
    return authorized && location.processingOwner === "payments_service" && location.checkoutAvailable;
  });
}

export function isLegacyCheckoutAvailable(payload: PaymentReadinessAuthorizedPayload): boolean {
  return payload.publicSummary.locations.some(
    (location) => location.processingOwner === "legacy_qos" && location.checkoutAvailable,
  );
}

export function toApprovedPublicSummary(payload: PaymentReadinessAuthorizedPayload) {
  const { publicSummary, document } = payload;
  return {
    storefrontPublicId: publicSummary.storefrontPublicId,
    registration: publicSummary.registration,
    environment: publicSummary.environment,
    isTest: publicSummary.isTest,
    currency: publicSummary.currency,
    locations: approvedPublicLocations(payload),
    paymentMethods: publicSummary.paymentMethods,
    configVersion: publicSummary.configVersion,
    branchScope: document.scope.authorizedBranches,
  };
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
  const leaks = findApprovedSummaryLeaks({
    storefrontPublicId: approved.storefrontPublicId,
    registration: approved.registration,
    environment: approved.environment,
    isTest: approved.isTest,
    currency: approved.currency,
    locations: approved.locations.map(({ locationPublicId, processingOwner, checkoutAvailable }) => ({
      locationPublicId,
      processingOwner,
      checkoutAvailable,
    })),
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
    legacyCheckoutAvailable: isLegacyCheckoutAvailable(payload),
    tenantSettingsState: payload.document.state,
    configVersion: approved.configVersion,
    missingConfiguration: payload.document.operator.missingConfiguration.map(safeMissingConfigurationMessage),
    newCheckoutsBlocked: payload.document.operator.newCheckoutsBlocked,
  };
  return summary;
}

export { APPROVED_PUBLIC_SUMMARY_KEYS };
