import type { ReactNode } from "react";

import { PortalPanel } from "@/components/portal/workspace/PortalWorkspace";
import { StatusBadge } from "@/design-system";
import type { PaymentSetup } from "@/lib/payments-settings/setup";
import type { StaffLocale } from "@/lib/staff/locale";

import { paymentReadinessCopy } from "../payment-readiness/copy";
import { resolvePaymentReadinessView } from "../payment-readiness/resolve-view";
import type {
  PaymentReadinessPublicLocation,
  PaymentReadinessSelection,
  PaymentReadinessView,
} from "../payment-readiness/types";
import { PAYMENT_CONNECTION_UNCONFIRMED_NOTICE, paymentConnectionUnconfirmed } from "./connection-guard";
import { ownerLabel } from "./RouteDetails";
import styles from "./setup.module.css";

export type SetupPreviewResult = {
  action: "check" | "activate" | "rollback";
  issues: string[];
  currentOwner: "legacy_qos" | "payments_service";
  proposedOwner: "legacy_qos" | "payments_service";
  manifest: { configVersion: number };
};

export type SetupPreviewProps = {
  selection: PaymentReadinessSelection;
  data: PaymentSetup;
  result: SetupPreviewResult;
  storeName: string;
  branchName: string;
  locationPublicId?: string;
  locale?: StaffLocale;
};

function EnglishFallback({ children }: { children: ReactNode }) {
  return (
    <span dir="ltr" lang="en">
      {children}
    </span>
  );
}

function currentSavedRoute(data: PaymentSetup) {
  return { document: data.current, publicSummary: data.publicPreview };
}

function LocalConfigurationBadge({
  location,
  locale,
  unconfirmed,
}: {
  location: PaymentReadinessPublicLocation;
  locale: StaffLocale;
  unconfirmed: boolean;
}) {
  const copy = paymentReadinessCopy(locale);
  const qosConfigured = !unconfirmed && location.paymentsReady;
  if (qosConfigured) {
    return (
      <EnglishFallback>
        <StatusBadge state="info" label={copy.configuredInQos} />
      </EnglishFallback>
    );
  }
  if (!location.authorized || unconfirmed) {
    return null;
  }
  return <StatusBadge state="config_required" label={copy.configurationRequired} />;
}

function CurrentCheckoutAvailability({ location, locale }: { location: PaymentReadinessPublicLocation; locale: StaffLocale }) {
  const copy = paymentReadinessCopy(locale);
  const legacyAvailable = location.processingOwner === "legacy_qos" && location.checkoutAvailable;
  const checkoutLabel = location.checkoutAvailable
    ? legacyAvailable
      ? copy.legacyCheckoutAvailable
      : copy.checkoutAvailable
    : location.processingOwner === "payments_service"
      ? copy.paymentsNotReady
      : copy.checkoutUnavailable;
  return (
    <span data-signal="checkout-availability" className={styles.method}>
      <EnglishFallback>
        <StatusBadge state={location.checkoutAvailable ? "available" : "inactive"} label={checkoutLabel} />
      </EnglishFallback>
    </span>
  );
}

function CurrentRouteSignals({
  view,
  locale,
  locationPublicId,
  unconfirmed,
}: {
  view: PaymentReadinessView;
  locale: StaffLocale;
  locationPublicId?: string;
  unconfirmed: boolean;
}) {
  const copy = paymentReadinessCopy(locale);
  if (view.kind !== "summary") {
    return (
      <div className={styles.method} data-panel-state={view.kind} data-provider-access-verified="false">
        {view.kind === "mismatch" ? <EnglishFallback>{copy.mismatchBody}</EnglishFallback> : null}
        <span data-signal="provider-access">
          <EnglishFallback>
            <StatusBadge state="pending" label={copy.providerAccessNotVerified} />
          </EnglishFallback>
        </span>
      </div>
    );
  }
  const location = view.locations.find((entry) => entry.locationPublicId === locationPublicId);
  if (!location) {
    return (
      <div className={styles.method} data-panel-state="unknown" data-provider-access-verified="false">
        <span data-signal="provider-access">
          <EnglishFallback>
            <StatusBadge state="pending" label={copy.providerAccessNotVerified} />
          </EnglishFallback>
        </span>
      </div>
    );
  }
  const qosConfigured = !unconfirmed && location.paymentsReady && location.authorized;
  const showCheckout = location.authorized;
  const legacyAvailable =
    showCheckout && location.processingOwner === "legacy_qos" && location.checkoutAvailable;
  return (
    <div
      className={styles.method}
      data-panel-state="summary"
      data-location={location.locationPublicId}
      data-branch-authorized={location.authorized ? "true" : "false"}
      data-qos-configured={qosConfigured ? "true" : "false"}
      data-checkout-available={showCheckout && location.checkoutAvailable ? "true" : "false"}
      data-legacy-checkout-available={legacyAvailable ? "true" : "false"}
      data-connection-unconfirmed={unconfirmed ? "true" : "false"}
      data-provider-access-verified="false"
    >
      <span data-signal="qos-configuration">
        <LocalConfigurationBadge location={location} locale={locale} unconfirmed={unconfirmed} />
      </span>
      {showCheckout ? <CurrentCheckoutAvailability location={location} locale={locale} /> : null}
      {location.authorized ? null : (
        <EnglishFallback>
          <StatusBadge state="inactive" label={copy.unauthorizedBranch} />
        </EnglishFallback>
      )}
      <span data-signal="provider-access">
        <EnglishFallback>
          <StatusBadge state="pending" label={copy.providerAccessNotVerified} />
        </EnglishFallback>
      </span>
    </div>
  );
}

export function SetupPreview({
  selection,
  data,
  result,
  storeName,
  branchName,
  locationPublicId,
  locale = "en",
}: SetupPreviewProps) {
  const copy = paymentReadinessCopy(locale);
  const unconfirmed = paymentConnectionUnconfirmed(data);
  const view = resolvePaymentReadinessView({
    selection,
    requestStatus: "authorized",
    payload: currentSavedRoute(data),
    locale,
  });
  return (
    <PortalPanel className={styles.card}>
      <div data-preview={result.action} role="status" className={styles.stack}>
        <h2 className="qosp-panel-title">{result.action === "check" ? "Sandbox configuration" :
          result.action === "rollback" ? "Rollback preview" : "Activation preview"}</h2>
        {result.issues.length ? <ul>{result.issues.map(issue => <li key={issue}>{issue}</li>)}</ul>
          : <span className={styles.method}>Local checks passed for {branchName}.</span>}
        <CurrentRouteSignals view={view} locale={locale} locationPublicId={locationPublicId} unconfirmed={unconfirmed} />
        {unconfirmed ? (
          <p className={styles.hint} dir="ltr" lang="en">{PAYMENT_CONNECTION_UNCONFIRMED_NOTICE}</p>
        ) : null}
        <p>New orders for {storeName} · {ownerLabel(result.currentOwner)} → {ownerLabel(result.proposedOwner)}</p>
        {result.action !== "check" && <p>All branches authorized for this storefront are included.</p>}
        <p className={styles.hint} dir="ltr" lang="en">{copy.nextCheckHint}</p>
        <p className={styles.hint}>Preview only. No provider call, payment or route change. Existing attempts keep their original owner.</p>
      </div>
      <details><summary>Proposed public design · v{result.manifest.configVersion}</summary>
        <pre dir="ltr">{JSON.stringify(result.manifest, null, 2)}</pre>
      </details>
    </PortalPanel>
  );
}
