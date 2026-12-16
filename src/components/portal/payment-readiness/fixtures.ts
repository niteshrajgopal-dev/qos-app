import type {
  PublicStorefrontPaymentSettings,
  TenantPaymentSettingsDocument,
} from "@/lib/payments-settings/contract";

import azurJson from "../../../../fixtures/storefront-payments/v1/azur.json";
import quotesJson from "../../../../fixtures/storefront-payments/v1/quotes.json";
import unregisteredJson from "../../../../fixtures/storefront-payments/v1/unregistered.json";

import type { PaymentReadinessAuthorizedPayload, PaymentReadinessSelection } from "./types";

export type StorefrontPaymentStoreKey = "quotes" | "azur" | "unregistered";

export type StorefrontPaymentFixtureFile = {
  store: StorefrontPaymentStoreKey;
  description: string;
  tenantAdmin: { read: { current: TenantPaymentSettingsDocument } };
  public: {
    withPaymentsService: PublicStorefrontPaymentSettings;
    rolledBackToLegacy: PublicStorefrontPaymentSettings;
  };
};

const FIXTURES: Record<StorefrontPaymentStoreKey, StorefrontPaymentFixtureFile> = {
  quotes: quotesJson as StorefrontPaymentFixtureFile,
  azur: azurJson as StorefrontPaymentFixtureFile,
  unregistered: unregisteredJson as StorefrontPaymentFixtureFile,
};

export function readStorefrontPaymentFixture(store: StorefrontPaymentStoreKey): StorefrontPaymentFixtureFile {
  return FIXTURES[store];
}

export function fixturePayload(store: StorefrontPaymentStoreKey): PaymentReadinessAuthorizedPayload {
  const fixture = readStorefrontPaymentFixture(store);
  return {
    document: fixture.tenantAdmin.read.current,
    publicSummary: fixture.public.withPaymentsService,
  };
}

export function fixtureSelection(store: StorefrontPaymentStoreKey): PaymentReadinessSelection {
  const document = readStorefrontPaymentFixture(store).tenantAdmin.read.current;
  return {
    tenantPublicId: document.scope.tenantPublicId,
    storefrontPublicId: document.scope.storefrontPublicId,
  };
}

/** Published tenant manifest with an incomplete provider route. Readiness must stay false. */
export function publishedManifestNotReadyPayload(): PaymentReadinessAuthorizedPayload {
  const quotes = readStorefrontPaymentFixture("quotes");
  const document: TenantPaymentSettingsDocument = {
    ...quotes.tenantAdmin.read.current,
    configVersion: 1,
    state: "published",
    operator: {
      ...quotes.tenantAdmin.read.current.operator,
      configurationComplete: false,
      missingConfiguration: ["Published payment route unavailable"],
    },
  };
  const publicSummary: PublicStorefrontPaymentSettings = {
    ...quotes.public.withPaymentsService,
    configVersion: 1,
    locations: quotes.public.withPaymentsService.locations.map((location) => ({
      ...location,
      checkoutAvailable: false,
    })),
  };
  return { document, publicSummary };
}
