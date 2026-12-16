import { readFileSync } from "node:fs";
import path from "node:path";

import type {
  PublicStorefrontPaymentSettings,
  TenantPaymentSettingsDocument,
} from "@/lib/payments-settings/contract";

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

export function readStorefrontPaymentFixture(store: StorefrontPaymentStoreKey): StorefrontPaymentFixtureFile {
  const filePath = path.join(process.cwd(), "fixtures/storefront-payments/v1", `${store}.json`);
  return JSON.parse(readFileSync(filePath, "utf8")) as StorefrontPaymentFixtureFile;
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
