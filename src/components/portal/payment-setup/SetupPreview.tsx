import { PortalPanel } from "@/components/portal/workspace/PortalWorkspace";
import type { PaymentSetup } from "@/lib/payments-settings/setup";
import type { StaffLocale } from "@/lib/staff/locale";

import { paymentReadinessCopy } from "../payment-readiness/copy";
import type { PaymentReadinessSelection } from "../payment-readiness/types";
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

export function SetupPreview({
  selection,
  data,
  result,
  storeName,
  branchName,
  locale = "en",
}: SetupPreviewProps) {
  const copy = paymentReadinessCopy(locale);
  void selection;
  void data;
  void copy;
  return (
    <PortalPanel className={styles.card}>
      <div data-preview={result.action} role="status" className={styles.stack}>
        <h2 className="qosp-panel-title">{result.action === "check" ? "Sandbox configuration" :
          result.action === "rollback" ? "Rollback preview" : "Activation preview"}</h2>
        {result.issues.length ? <ul>{result.issues.map(issue => <li key={issue}>{issue}</li>)}</ul>
          : <span className={styles.method}>Local checks passed for {branchName}.</span>}
        <p dir="ltr" lang="en">{paymentReadinessCopy("en").providerAccessNotVerified}</p>
        <p>New orders for {storeName} · {ownerLabel(result.currentOwner)} → {ownerLabel(result.proposedOwner)}</p>
        {result.action !== "check" && <p>All branches authorized for this storefront are included.</p>}
        <p className={styles.hint} dir="ltr" lang="en">{paymentReadinessCopy("en").nextCheckHint}</p>
        <p className={styles.hint}>Preview only. No provider call, payment or route change. Existing attempts keep their original owner.</p>
      </div>
      <details><summary>Proposed public design · v{result.manifest.configVersion}</summary>
        <pre dir="ltr">{JSON.stringify(result.manifest, null, 2)}</pre>
      </details>
    </PortalPanel>
  );
}
