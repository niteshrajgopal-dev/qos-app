import type { ReactNode } from "react";

import { Alert, Card, EmptyState, SkeletonText, StatusBadge } from "@/design-system";
import { staffDocumentDirection, type StaffLocale } from "@/lib/staff/locale";

import { paymentReadinessCopy } from "./copy";
import { resolvePaymentReadinessView } from "./resolve-view";
import type {
  PaymentReadinessPanelProps,
  PaymentReadinessPublicLocation,
  PaymentReadinessSummary,
  PaymentReadinessView,
} from "./types";

const dlStyle = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr)",
  gap: "var(--space-3)",
  margin: 0,
} as const;

const rowStyle = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr)",
  gap: "var(--space-1)",
  minWidth: 0,
} as const;

const labelStyle = {
  color: "var(--text-secondary)",
  fontSize: "var(--text-meta-size)",
  fontWeight: "var(--fw-medium)" as const,
} as const;

const valueStyle = {
  color: "var(--text-primary)",
  fontSize: "var(--text-body-sm-size)",
  overflowWrap: "anywhere" as const,
  minWidth: 0,
} as const;

function EnglishFallback({ children }: { children: ReactNode }) {
  return (
    <span dir="ltr" lang="en">
      {children}
    </span>
  );
}

function Definition({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div style={rowStyle}>
      <dt style={labelStyle}>{label}</dt>
      <dd style={{ ...valueStyle, margin: 0 }}>{children}</dd>
    </div>
  );
}

function panelCopy(locale: StaffLocale) {
  return paymentReadinessCopy(locale);
}

function ReadinessBadge({ summary, locale }: { summary: PaymentReadinessSummary; locale: StaffLocale }) {
  const copy = panelCopy(locale);
  if (summary.providerReady) {
    return (
      <EnglishFallback>
        <StatusBadge state="verified" label={copy.paymentsReady} />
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

function LocationRow({ location, locale }: { location: PaymentReadinessPublicLocation; locale: StaffLocale }) {
  const copy = panelCopy(locale);
  const paymentsReady = location.authorized && location.processingOwner === "payments_service" && location.checkoutAvailable;
  const legacyAvailable = location.processingOwner === "legacy_qos" && location.checkoutAvailable;
  const ownerLabel = location.processingOwner === "payments_service" ? copy.paymentsOwner : copy.legacyCheckout;
  const availabilityLabel = paymentsReady
    ? copy.paymentsReady
    : legacyAvailable
      ? copy.legacyCheckoutAvailable
      : location.processingOwner === "payments_service"
        ? copy.paymentsNotReady
        : copy.checkoutUnavailable;
  return (
    <li
      data-location={location.locationPublicId}
      data-processing-owner={location.processingOwner}
      data-branch-authorized={location.authorized ? "true" : "false"}
      data-payments-ready={paymentsReady ? "true" : "false"}
      data-legacy-checkout-available={legacyAvailable ? "true" : "false"}
      style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-2)", alignItems: "center", minWidth: 0 }}
    >
      <span dir="ltr" lang="en" style={valueStyle}>
        {location.locationPublicId}
      </span>
      <EnglishFallback>
        <StatusBadge
          state={location.processingOwner === "payments_service" ? "connected" : "info"}
          label={ownerLabel}
        />
      </EnglishFallback>
      <EnglishFallback>
        <StatusBadge
          state={paymentsReady ? "verified" : legacyAvailable ? "available" : "inactive"}
          label={availabilityLabel}
        />
      </EnglishFallback>
      {location.authorized ? null : (
        <EnglishFallback>
          <StatusBadge state="inactive" label={copy.unauthorizedBranch} />
        </EnglishFallback>
      )}
    </li>
  );
}

function SummaryBody({ summary, locale }: { summary: PaymentReadinessSummary; locale: StaffLocale }) {
  const copy = panelCopy(locale);
  const branchScope =
    summary.branchScope.mode === "any_bound_branch"
      ? copy.allBranches
      : summary.branchScope.locationPublicIds.join(", ");
  return (
    <>
      <div
        data-section="readiness"
        data-provider-ready={summary.providerReady ? "true" : "false"}
        data-legacy-checkout-available={summary.legacyCheckoutAvailable ? "true" : "false"}
        style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-2)", alignItems: "center" }}
      >
        <span style={labelStyle}>{copy.status}</span>
        <ReadinessBadge summary={summary} locale={locale} />
        {summary.legacyCheckoutAvailable ? (
          <EnglishFallback>
            <StatusBadge state="available" label={copy.legacyCheckoutAvailable} />
          </EnglishFallback>
        ) : null}
        {summary.tenantSettingsState === "published" ? <StatusBadge state="published" label={copy.published} /> : null}
      </div>
      <dl data-section="public-summary" style={{ ...dlStyle, marginTop: "var(--space-4)" }}>
        <Definition label={copy.selectedStore}>
          <span dir="ltr">{summary.storefrontPublicId}</span>
        </Definition>
        <Definition label={copy.branchScope}>
          <span dir="ltr">{branchScope}</span>
          <ul style={{ listStyle: "none", margin: "var(--space-2) 0 0", padding: 0, display: "grid", gap: "var(--space-2)" }}>
            {summary.locations.map((location) => (
              <LocationRow key={location.locationPublicId} location={location} locale={locale} />
            ))}
          </ul>
        </Definition>
        <Definition label={copy.sandbox}>{summary.environment}</Definition>
        <Definition
          label={
            <EnglishFallback>
              {copy.availableMethods}
            </EnglishFallback>
          }
        >
          {summary.methods.length === 0
            ? copy.checkoutUnavailable
            : summary.methods.map((method) => method.method).join(", ")}
        </Definition>
        <Definition label={copy.currency}>{summary.currencyCode}</Definition>
      </dl>
      <div data-section="missing-configuration" style={{ marginTop: "var(--space-4)" }}>
        {summary.missingConfiguration.length > 0 ? (
          <Alert tone="warning" title={copy.configurationRequired}>
            <ul style={{ margin: 0, paddingInlineStart: "var(--space-5)", overflowWrap: "anywhere" }}>
              {summary.missingConfiguration.map((item) => (
                <li key={item} dir="ltr" lang="en">
                  {item}
                </li>
              ))}
            </ul>
          </Alert>
        ) : summary.registration === "unregistered" ? (
          <Alert tone="warning" title={copy.configurationRequired}>
            <EnglishFallback>{copy.unregisteredCheckout}</EnglishFallback>
          </Alert>
        ) : null}
      </div>
    </>
  );
}

function PanelState({ view, locale }: { view: PaymentReadinessView; locale: StaffLocale }) {
  const copy = panelCopy(locale);
  if (view.kind === "loading") {
    return (
      <div role="status" aria-busy="true" aria-live="polite" data-panel-state="loading">
        <p style={{ ...labelStyle, margin: "0 0 var(--space-3)" }}>{copy.loading}</p>
        <SkeletonText lines={4} />
      </div>
    );
  }
  if (view.kind === "unauthorized") {
    return (
      <div data-panel-state="unauthorized">
        <EmptyState icon="ban" title={copy.unauthorizedTitle} body={copy.unauthorizedBody} />
      </div>
    );
  }
  if (view.kind === "unavailable") {
    return (
      <div data-panel-state="unavailable">
        <Alert tone="error" title={copy.unavailableTitle} />
      </div>
    );
  }
  if (view.kind === "unknown") {
    return (
      <div data-panel-state="unknown">
        <EmptyState icon="info" title={copy.unknownTitle} />
      </div>
    );
  }
  if (view.kind === "mismatch") {
    return (
      <div data-panel-state="mismatch">
        <Alert tone="warning" title={copy.mismatchTitle}>
          <EnglishFallback>{copy.mismatchBody}</EnglishFallback>
        </Alert>
      </div>
    );
  }
  return (
    <div data-panel-state="summary">
      <SummaryBody summary={view} locale={locale} />
    </div>
  );
}

export function PaymentReadinessPanel({
  selection,
  requestStatus,
  payload = null,
  locale = "en",
}: PaymentReadinessPanelProps) {
  const view = resolvePaymentReadinessView({ selection, requestStatus, payload, locale });
  const copy = panelCopy(locale);
  const direction = staffDocumentDirection(locale);

  return (
    <section
      aria-labelledby="qos-payment-readiness-title"
      lang={locale}
      dir={direction}
      data-payment-readiness="true"
      style={{ minWidth: 0, maxWidth: "100%" }}
    >
      <Card
        header={
          <h2 id="qos-payment-readiness-title" style={{ margin: 0, font: "inherit" }}>
            <EnglishFallback>{copy.title}</EnglishFallback>
          </h2>
        }
        style={{ minWidth: 0, maxWidth: "100%" }}
      >
        <PanelState view={view} locale={locale} />
      </Card>
    </section>
  );
}
