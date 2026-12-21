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

export function RouteDetails({ selection, data, urls, update, review, canReview, accessResult }: {
  selection: PaymentReadinessSelection;
  data: PaymentSetup;
  urls: Destinations;
  update: (next: Destinations) => void;
  canReview: boolean;
  accessResult?: Awaited<ReturnType<typeof import("./setup-client").checkServiceAccess>>;
  review: (action: PaymentPreview["action"] | "access" | "provider") => void;
}) {
  const { locale } = useStaffLocale();
  const { current, connection, publicPreview } = data;
  const op = current.operator;
  const rollback = op.processingOwner === "payments_service";
  const readVerified = accessResult?.access === "supported" || accessResult?.access === "incompatible";
  const facts = [
    ["QOS service", connection.serviceName ?? "QOS API"],
    ["Configured client ID", connection.serviceIdentity ?? "Default Azure credential"],
    ["Service identity", readVerified ? "Microsoft Entra · manifest read verified" : "Microsoft Entra · access unverified"],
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
          <PortalNotice>Switching new orders requires a time-limited operator approval for this store. Previewing leaves the current route unchanged.</PortalNotice>
        </PortalPanel>
        <PortalPanel className={styles.card}>
          <h2 className="qosp-panel-title">Connection</h2>
          <p className={styles.hint}>From the binding recorded in QOS. This does not check the provider’s live status.</p>
          <dl className={styles.facts}>
            {facts.map(([label, value]) => (
              <div key={label}><dt>{label}</dt><dd dir="ltr">{value ?? "Not recorded"}</dd></div>
            ))}
          </dl>
          <button type="button" className="qos-btn" data-variant="secondary"
            disabled={!canReview || !connection.applicationMatches || !op.providerAccountId}
            onClick={() => review("access")}>Check Payments read access</button>
          <p className={styles.hint}>Checks the Payments adapter and this merchant’s AED card settings. This step does not contact Stripe.</p>
          <div role="status">
            {accessResult?.access === "supported" && <>
              <p>Payments reports sandbox support for hosted AED card checkout.</p>
              {accessResult.merchantCard === "enabled" && <p>Payments lists AED card checkout for this merchant.</p>}
              {accessResult.merchantCard === "disabled" && <p>AED card checkout is unavailable for this merchant. Review the published grant and checkout pause in Payments Studio.</p>}
              {accessResult.merchantCard === "denied" && <p>Merchant access denied. Check the application and merchant assignment.</p>}
              {accessResult.merchantCard === "unavailable" && <p>Merchant settings could not be verified. Check the Payments service and published route version.</p>}
            </>}
            {accessResult?.access === "incompatible" && "The adapter does not confirm hosted AED card checkout. Review sandbox capabilities in Payments Studio."}
            {accessResult?.access === "denied" && "Access denied. Ask the operator to check the QOS identity and Payments.Read role."}
            {accessResult?.access === "unavailable" && "Could not verify access. Check the service identity and Payments API availability."}
          </div>
          {accessResult?.merchantCard === "enabled" && <>
            <button type="button" className="qos-btn" data-variant="secondary"
              disabled={!canReview || op.routeVersion == null}
              onClick={() => review("provider")}>Check Stripe sandbox access</button>
            <p className={styles.hint}>Tests Checkout Sessions read permission only. Payment creation, refunds and webhooks remain unverified.</p>
            <div role="status">
              {accessResult.stripeRead === "verified" && "Stripe sandbox Checkout Sessions read access verified."}
              {accessResult.stripeRead === "unverified" && "Stripe read access unverified. Check sandbox key permissions and Stripe availability."}
              {accessResult.stripeRead === "denied" && "Payments denied the Stripe check. Review application access."}
              {accessResult.stripeRead === "unavailable" && "Stripe check unavailable. Review the published account and service status."}
            </div>
          </>}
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
