import type { ReactNode } from "react";

import { PortalPanel } from "@/components/portal/workspace/PortalWorkspace";
import { StatusBadge } from "@/design-system";
import type { PaymentSetup } from "@/lib/payments-settings/setup";
import type { StaffLocale } from "@/lib/staff/locale";

import { paymentReadinessCopy } from "../payment-readiness/copy";
import { resolvePaymentReadinessView } from "../payment-readiness/resolve-view";
import type {
  PaymentReadinessSelection,
  PaymentReadinessSummary,
  PaymentReadinessView,
} from "../payment-readiness/types";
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

function LocalConfigurationBadge({ summary, locale }: { summary: PaymentReadinessSummary; locale: StaffLocale }) {
  const copy = paymentReadinessCopy(locale);
  if (summary.providerReady) {
    return (
      <EnglishFallback>
        <StatusBadge state="info" label={copy.configuredInQos} />
      </EnglishFallback>
    );
  }
  if (summary.registration === "unregistered" || summary.newCheckoutsBlocked) {
    return (
      <EnglishFallback>
        <StatusBadge state="inactive" label={copy.paymentsNotReady} />
      </EnglishFallback>
    );
  }
  return <StatusBadge state="config_required" label={copy.configurationRequired} />;
}

function CurrentCheckoutAvailability({ summary, locale }: { summary: PaymentReadinessSummary; locale: StaffLocale }) {
  const copy = paymentReadinessCopy(locale);
  const paymentsCheckoutAvailable = summary.locations.some(
    (location) => location.processingOwner === "payments_service" && location.checkoutAvailable,
  );
  const paymentsCheckoutUnavailable = summary.locations.some(
    (location) => location.processingOwner === "payments_service" && !location.checkoutAvailable,
  );
  const checkoutLabel = paymentsCheckoutAvailable
    ? copy.checkoutAvailable
    : paymentsCheckoutUnavailable
      ? copy.paymentsNotReady
      : summary.legacyCheckoutAvailable
        ? copy.legacyCheckoutAvailable
        : copy.checkoutUnavailable;
  const checkoutState = paymentsCheckoutAvailable || (summary.legacyCheckoutAvailable && !paymentsCheckoutUnavailable)
    ? "available"
    : "inactive";
  return (
    <span data-signal="checkout-availability" className={styles.method}>
      <EnglishFallback>
        <StatusBadge state={checkoutState} label={checkoutLabel} />
      </EnglishFallback>
      {summary.legacyCheckoutAvailable && checkoutLabel !== copy.legacyCheckoutAvailable ? (
        <EnglishFallback>
          <StatusBadge state="available" label={copy.legacyCheckoutAvailable} />
        </EnglishFallback>
      ) : null}
    </span>
  );
}

function CurrentRouteSignals({ view, locale }: { view: PaymentReadinessView; locale: StaffLocale }) {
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
  const checkoutAvailable = view.locations.some((location) => location.checkoutAvailable);
  return (
    <div
      className={styles.method}
      data-panel-state="summary"
      data-qos-configured={view.providerReady ? "true" : "false"}
      data-checkout-available={checkoutAvailable ? "true" : "false"}
      data-legacy-checkout-available={view.legacyCheckoutAvailable ? "true" : "false"}
      data-provider-access-verified="false"
    >
      <span data-signal="qos-configuration">
        <LocalConfigurationBadge summary={view} locale={locale} />
      </span>
      <CurrentCheckoutAvailability summary={view} locale={locale} />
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
  locale = "en",
}: SetupPreviewProps) {
  const copy = paymentReadinessCopy(locale);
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
        <CurrentRouteSignals view={view} locale={locale} />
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
