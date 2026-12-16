import { z } from "zod";

import { buildOutcomeMessaging } from "@/lib/checkout/checkout-payment-outcome";
import { UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE } from "@/lib/checkout/storefront-registration";
import type { CheckoutPaymentOutcomeStatus } from "@/lib/checkout/checkout-payment-outcome-contract";
import {
  contrastRatio,
  type StorefrontThemeDraft,
} from "@/lib/storefront/storefront-theme-schema";

/** Shape of the stored tenant section; bumped only for breaking changes. */
export const PAYMENT_SETTINGS_SCHEMA_VERSION = 1;

/** Contract version of `GET /api/public/storefronts/{id}/payment-settings`. */
export const PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSION = 1;

export const SUPPORTED_PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSIONS = [
  PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSION,
] as const;

/** Built-in defaults that were never published (every storefront before QOS-243). */
export const DEFAULT_CONFIG_VERSION = 0;

export type ProcessingOwner = "legacy_qos" | "payments_service";
export type PaymentsEnvironment = "sandbox";
export type PaymentSettingsState = "default" | "draft" | "published";

/**
 * `unconfirmed` means nobody has shown the capability works for this
 * account. It is never offered to customers.
 */
export type CapabilityState = "enabled" | "disabled" | "unconfirmed";

export const PAYMENT_METHODS = ["card", "apple_pay", "google_pay"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const CHECKOUT_CORNER_RADII = ["none", "small", "medium", "large"] as const;
export type CheckoutCornerRadius = (typeof CHECKOUT_CORNER_RADII)[number];

export const MIN_CHECKOUT_TEXT_CONTRAST = 4.5;

export type AuthorizedBranches =
  | { mode: "any_bound_branch" }
  | { mode: "listed"; locationPublicIds: string[] };

export type PaymentSettingsScope = {
  tenantPublicId: string;
  storefrontPublicId: string;
  authorizedBranches: AuthorizedBranches;
};

export type PaymentCapabilities = {
  hostedCheckout: CapabilityState;
  refunds: CapabilityState;
  partialRefunds: CapabilityState;
  paymentMethods: Record<PaymentMethod, CapabilityState>;
};

/**
 * Operator-owned section. Tenant administrators can read it but never write
 * it. Published routes supersede the deployment mapping for that store.
 */
export type OperatorPaymentSettings = {
  registration: "registered" | "unregistered";
  bindingKey: string | null;
  /** Present only on operator publications. Unlisted branches must be unavailable. */
  routeVersion?: number;
  environment: PaymentsEnvironment;
  currency: { code: "AED"; exponent: 2 };
  /** Owner of new attempts at authorized branches. Other branches stay `legacy_qos`. */
  processingOwner: ProcessingOwner;
  pilotEnabled: boolean;
  merchantReference: string | null;
  /** Payments event merchant UUID (`merchant_id`). */
  merchantId: string | null;
  provider: "stripe";
  /** Payments-owned account UUID, absent on the original environment mapping. */
  providerAccountId: string | null;
  returnUrl: string | null;
  cancelUrl: string | null;
  redirectAllowlist: string[];
  capabilities: PaymentCapabilities;
  configurationComplete: boolean;
  /** Names of missing or invalid settings, never their values. */
  missingConfiguration: string[];
  /** New checkouts are refused: the storefront is unregistered and a configured redirect points at another store. */
  newCheckoutsBlocked: boolean;
  /**
   * Where a legacy QOS checkout returns. `storefront_urls` stores return to
   * their own `returnUrl` and `cancelUrl`; `ready` is false when those are
   * missing or unsafe, and legacy checkouts are then refused.
   */
  legacyCheckoutReturn: {
    source: "server_checkout_urls" | "storefront_urls";
    ready: boolean;
  };
};

export type TenantPaymentSettings = {
  schemaVersion: typeof PAYMENT_SETTINGS_SCHEMA_VERSION;
  paymentMethods: {
    enabled: PaymentMethod[];
    defaultMethod: PaymentMethod;
  };
  checkoutCopy: {
    overrides: Partial<Record<CheckoutCopyKey, { en?: string; ar?: string }>>;
  };
  branding: {
    buttonBackground?: string;
    buttonText?: string;
    cornerRadius?: CheckoutCornerRadius;
  };
};

export type TenantPaymentSettingsDocument = {
  schemaVersion: typeof PAYMENT_SETTINGS_SCHEMA_VERSION;
  configVersion: number;
  state: PaymentSettingsState;
  scope: PaymentSettingsScope;
  operator: OperatorPaymentSettings;
  tenant: TenantPaymentSettings;
};

export class PaymentSettingsValidationError extends Error {
  readonly statusCode: number;
  readonly field?: string;
  readonly issues: Array<{ field: string; message: string }>;

  constructor(
    message: string,
    field?: string,
    issues: Array<{ field: string; message: string }> = [],
    statusCode = 400,
  ) {
    super(message);
    this.name = "PaymentSettingsValidationError";
    this.field = field;
    this.issues = issues.length > 0 ? issues : field ? [{ field, message }] : [];
    this.statusCode = statusCode;
  }
}

// ---------------------------------------------------------------------------
// Checkout copy
// ---------------------------------------------------------------------------

const OUTCOME_STATUSES: CheckoutPaymentOutcomeStatus[] = [
  "pending",
  "provider_handoff",
  "unknown",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
];

export const CHECKOUT_COPY_KEYS = [
  ...OUTCOME_STATUSES.flatMap((status) => [
    `status.${status}.title` as const,
    `status.${status}.body` as const,
  ]),
  "action.continueToPayment",
  "action.retry",
  "error.paymentsUnavailable",
  "error.storefrontNotRegistered",
] as const;

export type CheckoutCopyKey = (typeof CHECKOUT_COPY_KEYS)[number];

export type CheckoutCopyEntry = {
  en: string;
  /** Null until an approved Arabic string exists; the storefront shows `en`. */
  ar: string | null;
  /** Screen-reader live-region politeness for status changes. */
  announce: "polite" | "assertive" | "none";
  maxLength: number;
  tenantEditable: boolean;
};

const TITLE_MAX = 80;
const BODY_MAX = 240;
const ACTION_MAX = 40;

function announceFor(status: CheckoutPaymentOutcomeStatus): CheckoutCopyEntry["announce"] {
  return status === "failed" || status === "expired" ? "assertive" : "polite";
}

/**
 * Status titles and bodies reuse the approved English and Arabic outcome
 * messages. Sandbox bodies carry the "no real charge" disclosure, so they are
 * not tenant-editable. Entries with `ar: null` have no approved Arabic yet;
 * the action and error Arabic was approved on QOS-243.
 */
export function defaultCheckoutCopy(): Record<CheckoutCopyKey, CheckoutCopyEntry> {
  const copy = {} as Record<CheckoutCopyKey, CheckoutCopyEntry>;

  for (const status of OUTCOME_STATUSES) {
    const messaging = buildOutcomeMessaging(status);
    copy[`status.${status}.title`] = {
      en: messaging.titleEn,
      ar: messaging.titleAr,
      announce: announceFor(status),
      maxLength: TITLE_MAX,
      tenantEditable: true,
    };
    copy[`status.${status}.body`] = {
      en: messaging.bodyEn,
      ar: messaging.bodyAr,
      announce: "none",
      maxLength: BODY_MAX,
      tenantEditable: false,
    };
  }

  copy["action.continueToPayment"] = {
    en: "Continue to payment",
    ar: "المتابعة إلى الدفع",
    announce: "none",
    maxLength: ACTION_MAX,
    tenantEditable: true,
  };
  copy["action.retry"] = {
    en: "Try again",
    ar: "إعادة المحاولة",
    announce: "none",
    maxLength: ACTION_MAX,
    tenantEditable: true,
  };
  copy["error.paymentsUnavailable"] = {
    en: "Payments are temporarily unavailable for this storefront. No payment was taken.",
    ar: "خدمة الدفع غير متاحة مؤقتًا في هذا المتجر. لم يُخصم أي مبلغ.",
    announce: "assertive",
    maxLength: BODY_MAX,
    tenantEditable: false,
  };
  copy["error.storefrontNotRegistered"] = {
    en: UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE,
    ar: "الدفع غير متاح في هذا المتجر بعد. لم يُخصم أي مبلغ.",
    announce: "assertive",
    maxLength: BODY_MAX,
    tenantEditable: false,
  };

  return copy;
}

function copyTextIssues(text: string, maxLength: number): string | null {
  if (text.trim() !== text || text.length === 0) {
    return "Copy must not be empty or start or end with spaces.";
  }
  if (text.length > maxLength) {
    return `Copy must be at most ${maxLength} characters.`;
  }
  if (/[<>{}]/.test(text) || /[\u0000-\u001f]/.test(text)) {
    return "Copy must be plain text without markup or control characters.";
  }
  if (findPublicPaymentSettingsLeaks(text).length > 0) {
    return "Remove internal identifiers, configuration values and credentials from public copy.";
  }
  const latinLetters = text.replace(/[^A-Za-z]/g, "");
  if (latinLetters.length >= 4 && latinLetters === latinLetters.toUpperCase()) {
    return "Copy must be sentence case, not all capitals.";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Tenant section: defaults, validation
// ---------------------------------------------------------------------------

export function defaultTenantPaymentSettings(): TenantPaymentSettings {
  return {
    schemaVersion: PAYMENT_SETTINGS_SCHEMA_VERSION,
    paymentMethods: { enabled: ["card"], defaultMethod: "card" },
    checkoutCopy: { overrides: {} },
    branding: {},
  };
}

const HEX_COLOR = z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Use a #RRGGBB colour.");

const copyOverrideSchema = z.strictObject({
  en: z.string().optional(),
  ar: z.string().optional(),
});

const tenantSettingsSchema = z.strictObject({
  schemaVersion: z.literal(PAYMENT_SETTINGS_SCHEMA_VERSION),
  paymentMethods: z.strictObject({
    enabled: z.array(z.enum(PAYMENT_METHODS)).min(1),
    defaultMethod: z.enum(PAYMENT_METHODS),
  }),
  checkoutCopy: z.strictObject({
    overrides: z.partialRecord(z.enum(CHECKOUT_COPY_KEYS), copyOverrideSchema),
  }),
  branding: z.strictObject({
    buttonBackground: HEX_COLOR.optional(),
    buttonText: HEX_COLOR.optional(),
    cornerRadius: z.enum(CHECKOUT_CORNER_RADII).optional(),
  }),
});

function zodIssues(error: z.ZodError, prefix: string) {
  return error.issues.map((issue) => {
    const path = issue.path.map(String).join(".");
    const field = [prefix, path].filter(Boolean).join(".");
    if (issue.code === "unrecognized_keys") {
      return {
        field: [field, issue.keys[0]].filter(Boolean).join("."),
        message: `${issue.keys.join(", ")} cannot be set here.`,
      };
    }
    return { field, message: issue.message };
  });
}

/**
 * Validates the tenant-editable section against the operator's capabilities.
 * Unknown keys fail, which is how a request that tries to set an operator
 * field, another tenant or another storefront is refused.
 */
export function validateTenantPaymentSettings(
  input: unknown,
  capabilities: PaymentCapabilities,
  field = "tenant",
): TenantPaymentSettings {
  const parsed = tenantSettingsSchema.safeParse(input);
  if (!parsed.success) {
    const issues = zodIssues(parsed.error, field);
    throw new PaymentSettingsValidationError(
      "Payment settings are invalid.",
      issues[0]?.field ?? field,
      issues,
    );
  }

  const settings = parsed.data as TenantPaymentSettings;
  const issues: Array<{ field: string; message: string }> = [];

  const enabled = settings.paymentMethods.enabled;
  if (new Set(enabled).size !== enabled.length) {
    issues.push({ field: `${field}.paymentMethods.enabled`, message: "List each method once." });
  }
  for (const method of enabled) {
    if (capabilities.paymentMethods[method] !== "enabled") {
      issues.push({
        field: `${field}.paymentMethods.enabled`,
        message: `${method} is not available for this storefront's payment account.`,
      });
    }
  }
  if (!enabled.includes(settings.paymentMethods.defaultMethod)) {
    issues.push({
      field: `${field}.paymentMethods.defaultMethod`,
      message: "The default method must be one of the enabled methods.",
    });
  }

  const catalogue = defaultCheckoutCopy();
  for (const [key, override] of Object.entries(settings.checkoutCopy.overrides)) {
    const entry = catalogue[key as CheckoutCopyKey];
    if (!entry.tenantEditable) {
      issues.push({
        field: `${field}.checkoutCopy.overrides.${key}`,
        message: "This message is fixed by QOS and cannot be changed.",
      });
      continue;
    }
    for (const locale of ["en", "ar"] as const) {
      const text = override?.[locale];
      if (text === undefined) {
        continue;
      }
      const problem = copyTextIssues(text, entry.maxLength);
      if (problem) {
        issues.push({ field: `${field}.checkoutCopy.overrides.${key}.${locale}`, message: problem });
      }
    }
  }

  const { buttonBackground, buttonText } = settings.branding;
  if ((buttonBackground === undefined) !== (buttonText === undefined)) {
    issues.push({
      field: `${field}.branding`,
      message: "Set buttonBackground and buttonText together.",
    });
  } else if (buttonBackground && buttonText) {
    const ratio = contrastRatio(buttonText, buttonBackground);
    if (ratio < MIN_CHECKOUT_TEXT_CONTRAST) {
      issues.push({
        field: `${field}.branding.buttonText`,
        message: `Contrast ratio ${ratio.toFixed(2)}:1 is below the required ${MIN_CHECKOUT_TEXT_CONTRAST}:1.`,
      });
    }
  }

  if (issues.length > 0) {
    throw new PaymentSettingsValidationError(
      "Payment settings are invalid.",
      issues[0].field,
      issues,
    );
  }

  return settings;
}

/**
 * Stored settings are re-read leniently: a method the operator later marks
 * unavailable is dropped instead of breaking the storefront.
 */
export function normalizeStoredTenantPaymentSettings(
  value: unknown,
  capabilities: PaymentCapabilities,
): TenantPaymentSettings {
  const parsed = tenantSettingsSchema.safeParse(value);
  if (!parsed.success) {
    return defaultTenantPaymentSettings();
  }

  const settings = parsed.data as TenantPaymentSettings;
  const enabled = settings.paymentMethods.enabled.filter(
    (method, index, all) =>
      capabilities.paymentMethods[method] === "enabled" && all.indexOf(method) === index,
  );
  const methods = enabled.length > 0 ? enabled : defaultTenantPaymentSettings().paymentMethods.enabled;
  return {
    ...settings,
    paymentMethods: {
      enabled: methods,
      defaultMethod: methods.includes(settings.paymentMethods.defaultMethod)
        ? settings.paymentMethods.defaultMethod
        : methods[0],
    },
  };
}

export function isBranchAuthorized(scope: PaymentSettingsScope, locationPublicId: string) {
  return (
    scope.authorizedBranches.mode === "any_bound_branch" ||
    scope.authorizedBranches.locationPublicIds.includes(locationPublicId)
  );
}

// ---------------------------------------------------------------------------
// Public subset
// ---------------------------------------------------------------------------

export const PUBLIC_CHECKOUT_POLLING = {
  initialDelayMs: 2_000,
  backoffMultiplier: 1.5,
  maxDelayMs: 15_000,
  maxDurationMs: 10 * 60_000,
  retryOnHttpStatuses: [429, 502, 503, 504],
} as const;

export type PublicCheckoutPolling = {
  initialDelayMs: number;
  backoffMultiplier: number;
  maxDelayMs: number;
  maxDurationMs: number;
  retryOnHttpStatuses: number[];
};

export type PublicStorefrontPaymentSettings = {
  contractVersion: typeof PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSION;
  storefrontPublicId: string;
  configVersion: number;
  registration: OperatorPaymentSettings["registration"];
  environment: PaymentsEnvironment;
  isTest: true;
  currency: { code: "AED"; exponent: 2 };
  locations: Array<{
    locationPublicId: string;
    processingOwner: ProcessingOwner;
    checkoutAvailable: boolean;
  }>;
  hostedCheckout: {
    allowedRedirectHosts: string[];
    returnUrl: string | null;
    cancelUrl: string | null;
  };
  paymentMethods: {
    available: Array<{ method: PaymentMethod; isDefault: boolean }>;
    defaultMethod: PaymentMethod;
  };
  checkoutCopy: {
    locales: Array<{ locale: "en" | "ar"; direction: "ltr" | "rtl" }>;
    entries: Record<
      CheckoutCopyKey,
      { en: string; ar: string | null; announce: CheckoutCopyEntry["announce"] }
    >;
    arabicPendingApproval: CheckoutCopyKey[];
  };
  branding: {
    buttonBackground: string;
    buttonText: string;
    cornerRadius: CheckoutCornerRadius;
    contrastRatio: number;
  };
  checkout: {
    contractVersions: number[];
    links: {
      createAttempt: string;
      attemptStatus: string;
      latestReturn: string;
    };
    polling: PublicCheckoutPolling;
  };
};

const FALLBACK_BUTTON_BACKGROUND = "#2F2322";
const LIGHT_TEXT = "#FFFFFF";
const DARK_TEXT = "#1A1A1A";

function readableTextOn(background: string) {
  return contrastRatio(LIGHT_TEXT, background) >= contrastRatio(DARK_TEXT, background)
    ? LIGHT_TEXT
    : DARK_TEXT;
}

function resolveBranding(
  tenant: TenantPaymentSettings,
  theme: StorefrontThemeDraft | null,
): PublicStorefrontPaymentSettings["branding"] {
  let background = tenant.branding.buttonBackground ?? theme?.colors.primary ?? FALLBACK_BUTTON_BACKGROUND;
  let text = tenant.branding.buttonText ?? readableTextOn(background);
  if (contrastRatio(text, background) < MIN_CHECKOUT_TEXT_CONTRAST) {
    text = readableTextOn(background);
  }
  if (contrastRatio(text, background) < MIN_CHECKOUT_TEXT_CONTRAST) {
    background = FALLBACK_BUTTON_BACKGROUND;
    text = LIGHT_TEXT;
  }

  return {
    buttonBackground: background.toUpperCase(),
    buttonText: text.toUpperCase(),
    cornerRadius: tenant.branding.cornerRadius ?? "medium",
    contrastRatio: Math.floor(contrastRatio(text, background) * 100) / 100,
  };
}

function resolveCopy(tenant: TenantPaymentSettings): PublicStorefrontPaymentSettings["checkoutCopy"] {
  const catalogue = defaultCheckoutCopy();
  const entries = {} as PublicStorefrontPaymentSettings["checkoutCopy"]["entries"];
  const pending: CheckoutCopyKey[] = [];

  for (const key of CHECKOUT_COPY_KEYS) {
    const base = catalogue[key];
    const override = base.tenantEditable ? tenant.checkoutCopy.overrides[key] : undefined;
    const en = override?.en ?? base.en;
    // A tenant's English override invalidates the approved Arabic for that key.
    const ar = override?.ar ?? (override?.en ? null : base.ar);
    entries[key] = { en, ar, announce: base.announce };
    if (ar === null) {
      pending.push(key);
    }
  }

  return {
    locales: [
      { locale: "en", direction: "ltr" },
      { locale: "ar", direction: "rtl" },
    ],
    entries,
    arabicPendingApproval: pending,
  };
}

export function locationProcessingOwner(
  document: Pick<TenantPaymentSettingsDocument, "scope" | "operator">,
  locationPublicId: string,
): ProcessingOwner {
  return document.operator.processingOwner === "payments_service" &&
    isBranchAuthorized(document.scope, locationPublicId)
    ? "payments_service"
    : "legacy_qos";
}

export function toPublicStorefrontPaymentSettings(
  document: TenantPaymentSettingsDocument,
  context: {
    boundLocationPublicIds: string[];
    theme: StorefrontThemeDraft | null;
  },
): PublicStorefrontPaymentSettings {
  const { operator, tenant, scope } = document;
  const enabled = tenant.paymentMethods.enabled.filter(
    (method) => operator.capabilities.paymentMethods[method] === "enabled",
  );
  const defaultMethod = enabled.includes(tenant.paymentMethods.defaultMethod)
    ? tenant.paymentMethods.defaultMethod
    : (enabled[0] ?? "card");

  const publicSettings: PublicStorefrontPaymentSettings = {
    contractVersion: PUBLIC_PAYMENT_SETTINGS_CONTRACT_VERSION,
    storefrontPublicId: scope.storefrontPublicId,
    configVersion: document.configVersion,
    registration: operator.registration,
    environment: operator.environment,
    isTest: true,
    currency: { code: operator.currency.code, exponent: operator.currency.exponent },
    locations: context.boundLocationPublicIds.map((locationPublicId) => {
      const processingOwner = locationProcessingOwner(document, locationPublicId);
      return {
        locationPublicId,
        processingOwner,
        checkoutAvailable:
          !operator.newCheckoutsBlocked &&
          (operator.routeVersion === undefined || isBranchAuthorized(scope, locationPublicId)) &&
          (processingOwner === "legacy_qos"
            ? operator.legacyCheckoutReturn.ready
            : operator.configurationComplete),
      };
    }),
    hostedCheckout: {
      allowedRedirectHosts: [...operator.redirectAllowlist],
      returnUrl: operator.registration === "registered" ? operator.returnUrl : null,
      cancelUrl: operator.registration === "registered" ? operator.cancelUrl : null,
    },
    paymentMethods: {
      available: enabled.map((method) => ({ method, isDefault: method === defaultMethod })),
      defaultMethod,
    },
    checkoutCopy: resolveCopy(tenant),
    branding: resolveBranding(tenant, context.theme),
    checkout: {
      contractVersions: [1, 2],
      links: {
        createAttempt: "/api/public/checkout/payment-attempts",
        attemptStatus: "/api/public/checkout/payment-attempts/{paymentAttemptPublicId}",
        latestReturn: "/api/public/checkout/payment-returns/latest",
      },
      polling: {
        ...PUBLIC_CHECKOUT_POLLING,
        retryOnHttpStatuses: [...PUBLIC_CHECKOUT_POLLING.retryOnHttpStatuses],
      },
    },
  };

  assertPublicPaymentSettingsAreSafe(publicSettings);
  return publicSettings;
}

// ---------------------------------------------------------------------------
// Leak guard
// ---------------------------------------------------------------------------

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

/** Returns a description of every key or value that must never be public. */
export function findPublicPaymentSettingsLeaks(value: unknown, path = "$"): string[] {
  if (typeof value === "string") {
    return FORBIDDEN_PUBLIC_VALUES.filter(({ pattern }) => pattern.test(value)).map(
      ({ label }) => `${path}: ${label}`,
    );
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => findPublicPaymentSettingsLeaks(entry, `${path}[${index}]`));
  }
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, nested]) => [
      ...(FORBIDDEN_PUBLIC_KEY.test(key) ? [`${path}.${key}: operator-only field`] : []),
      ...findPublicPaymentSettingsLeaks(nested, `${path}.${key}`),
    ]);
  }
  return [];
}

export function assertPublicPaymentSettingsAreSafe(value: unknown) {
  const leaks = findPublicPaymentSettingsLeaks(value);
  if (leaks.length > 0) {
    throw new Error(`Public payment settings would expose: ${leaks.join("; ")}`);
  }
}
