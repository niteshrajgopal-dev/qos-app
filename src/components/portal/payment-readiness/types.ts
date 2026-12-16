import type {
  PaymentMethod,
  PaymentSettingsState,
  PublicStorefrontPaymentSettings,
  TenantPaymentSettingsDocument,
} from "@/lib/payments-settings/contract";
import type { StaffLocale } from "@/lib/staff/locale";

/** How the parent loaded the authorized payload. Distinct from provider readiness. */
export type PaymentReadinessRequestStatus =
  | "loading"
  | "unknown"
  | "unavailable"
  | "unauthorized"
  | "authorized";

export type PaymentReadinessSelection = {
  tenantPublicId: string;
  storefrontPublicId: string;
};

export type PaymentReadinessAuthorizedPayload = {
  document: TenantPaymentSettingsDocument;
  publicSummary: PublicStorefrontPaymentSettings;
};

export type PaymentReadinessPanelProps = {
  selection: PaymentReadinessSelection;
  requestStatus: PaymentReadinessRequestStatus;
  /** Ignored when `requestStatus` is not `authorized`, and rejected on scope mismatch. */
  payload?: PaymentReadinessAuthorizedPayload | null;
  locale?: StaffLocale;
};

export type PaymentReadinessBranchScope =
  | { mode: "any_bound_branch" }
  | { mode: "listed"; locationPublicIds: string[] };

export type PaymentReadinessPublicLocation = {
  locationPublicId: string;
  checkoutAvailable: boolean;
};

export type PaymentReadinessSummary = {
  kind: "summary";
  storefrontPublicId: string;
  registration: "registered" | "unregistered";
  branchScope: PaymentReadinessBranchScope;
  locations: PaymentReadinessPublicLocation[];
  environment: "sandbox";
  isTest: true;
  methods: Array<{ method: PaymentMethod; isDefault: boolean }>;
  currencyCode: "AED";
  /** Operator + public checkout agreement. Never derived from a published manifest alone. */
  providerReady: boolean;
  tenantSettingsState: PaymentSettingsState;
  configVersion: number;
  missingConfiguration: string[];
  newCheckoutsBlocked: boolean;
};

export type PaymentReadinessView =
  | { kind: "loading" }
  | { kind: "unknown" }
  | { kind: "unavailable" }
  | { kind: "unauthorized" }
  | { kind: "mismatch" }
  | PaymentReadinessSummary;

export type PaymentReadinessDemoId =
  | "quotes"
  | "azur"
  | "unregistered"
  | "mismatch"
  | "loading"
  | "unknown"
  | "unavailable"
  | "unauthorized"
  | "manifest-not-ready";
