import { PortalField, PortalNotice, PortalPanel } from "@/components/portal/workspace/PortalWorkspace";
import { useStaffLocale } from "@/components/staff/StaffLocaleProvider";
import type { PaymentSetup, PaymentPreview } from "@/lib/payments-settings/setup";
import { PaymentReadinessPanel } from "../payment-readiness/PaymentReadinessPanel";
import type { PaymentReadinessSelection } from "../payment-readiness/types";
import { PAYMENT_CONNECTION_UNCONFIRMED_NOTICE, paymentConnectionUnconfirmed } from "./connection-guard";
import styles from "./setup.module.css";

export type Destinations = { returnUrl: string; cancelUrl: string };
export function ownerLabel(owner: "legacy_qos" | "payments_service") {
  return owner === "legacy_qos" ? "Legacy QOS" : "Payments";
}

export function RouteDetails({ selection, data, urls, update, review, canReview }: {
  selection: PaymentReadinessSelection;
  data: PaymentSetup;
  urls: Destinations;
  update: (next: Destinations) => void;
  canReview: boolean;
  review: (action: PaymentPreview["action"]) => void;
}) {
  const { locale } = useStaffLocale();
  const { current, connection, publicPreview } = data;
  const op = current.operator;
  const rollback = op.processingOwner === "payments_service";
  const facts = [
    ["QOS service", connection.serviceName ?? "QOS API"],
    ["Configured client ID", connection.serviceIdentity ?? "Default Azure credential"],
    ["Service identity", "Microsoft Entra · access unverified"],
    ["Application ID", connection.applicationId],
    ["Merchant", op.merchantReference],
    ["Provider account", op.providerAccountId],
    ["Payments binding", connection.bindingVersion ? "Version " + connection.bindingVersion : null],
    ["Signed inbox", connection.inboxPath],
    ["Signing key", connection.inboxConfigured ? "Configured" : "Needs configuration"],
    ["Payment methods", publicPreview.paymentMethods.available.map(m => m.method).join(", ") || "None available"],
    ["Apple Pay / Google Pay", "Unconfirmed"],
  ];
  return (
    <div className={styles.grid}>
      <div className={styles.stack}>
        <PortalPanel className={styles.card}>
          <h2 className="qosp-panel-title">Store routing</h2>
          <p className={styles.hint}>New orders use {ownerLabel(op.processingOwner)}. Existing payments and refunds stay with their original processor.</p>
          <PortalField label="Payment complete URL">
            <input dir="ltr" type="url" className="qos-input" value={urls.returnUrl}
              onChange={e => update({ ...urls, returnUrl: e.target.value })} />
          </PortalField>
          <PortalField label="Cancellation URL">
            <input dir="ltr" type="url" className="qos-input" value={urls.cancelUrl}
              onChange={e => update({ ...urls, cancelUrl: e.target.value })} />
          </PortalField>
          <p className={styles.hint}>Test a registered store domain with the approved paths. URL proposals are temporary and excluded from design drafts.</p>
          {(urls.returnUrl !== (op.returnUrl ?? "") || urls.cancelUrl !== (op.cancelUrl ?? "")) &&
            <button type="button" className="qos-btn" data-variant="secondary"
              onClick={() => update({ returnUrl: op.returnUrl ?? "", cancelUrl: op.cancelUrl ?? "" })}>
              Restore approved URLs
            </button>}
          <button type="button" className="qos-btn" data-variant="secondary"
            disabled={!canReview} onClick={() => review(rollback ? "rollback" : "activate")}>
            {rollback ? "Preview rollback" : "Preview activation"}
          </button>
          <PortalNotice>Publishing and switching new orders require Payments Studio approval. Previews leave the current route unchanged.</PortalNotice>
        </PortalPanel>
        <PortalPanel className={styles.card}>
          <h2 className="qosp-panel-title">Connection</h2>
          <p className={styles.hint}>From the binding recorded in QOS. This does not check the provider’s live status.</p>
          <dl className={styles.facts}>
            {facts.map(([label, value]) => (
              <div key={label}><dt>{label}</dt><dd dir="ltr">{value ?? "Not recorded"}</dd></div>
            ))}
          </dl>
          {!op.providerAccountId && <PortalNotice tone="warning">Ask the operator to confirm the provider account in Payments Studio.</PortalNotice>}
          {!connection.applicationMatches && <PortalNotice tone="warning">Ask the operator to verify the Payments application and redirect.</PortalNotice>}
          {!connection.inboxConfigured && <PortalNotice tone="warning">Configure the signing key for the shared inbox.</PortalNotice>}
        </PortalPanel>
      </div>
      <div className={styles.stack}>
        {op.registration === "registered" && op.processingOwner === "payments_service" &&
          paymentConnectionUnconfirmed({ current, connection })
          ? <PortalNotice tone="warning">{PAYMENT_CONNECTION_UNCONFIRMED_NOTICE}</PortalNotice>
          : <PaymentReadinessPanel selection={selection} requestStatus="authorized" locale={locale}
              payload={{ document: current, publicSummary: publicPreview }} />}
      </div>
    </div>
  );
}

export function Changes({ data }: { data: PaymentSetup }) {
  const entries = [
    ["Draft", data.history.draft], ["Published design", data.history.design], ["Payment route", data.history.route],
  ] as const;
  return (
    <PortalPanel className={styles.card}>
      <h2 className="qosp-panel-title">Last changes</h2>
      <dl className={styles.facts}>
        {entries.map(([label, change]) => <div key={label}>
          <dt>{label}</dt>
          <dd>{change ? <><bdi>{change.by ?? "Operator name unavailable"}</bdi> · <time dateTime={change.at}>
            {new Date(change.at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })} UTC
          </time></> : "No saved version"}</dd>
        </div>)}
      </dl>
    </PortalPanel>
  );
}
