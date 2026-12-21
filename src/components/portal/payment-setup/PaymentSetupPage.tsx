"use client";

import type { SaveResult } from "./setup-client";
import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";

import { usePortalShell } from "@/components/portal/portal-shell-context";
import { PortalArea, PortalBadge, PortalField, PortalNotice, PortalPageHeader } from "@/components/portal/workspace/PortalWorkspace";
import { useStaffLocale } from "@/components/staff/StaffLocaleProvider";
import type { PaymentSetup } from "@/lib/payments-settings/setup";
import { PaymentReadinessPanel } from "../payment-readiness/PaymentReadinessPanel";
import { PaymentEditor } from "./PaymentEditor";
import { errorState, loadSetup, loadStores, type Selection, type SetupStatus, type Store } from "./setup-client";
import styles from "./setup.module.css";

export function PaymentSetupPage() {
  const { tenantId, tenantPublicId, branch } = usePortalShell();
  return (
    <PortalArea>
      <PortalPageHeader
        title={<span lang="en">Payment setup</span>}
        description={<span lang="en">Review the store’s payment route and design its checkout.</span>}
        actions={<PortalBadge tone="warm"><span lang="en">Sandbox · AED</span></PortalBadge>}
      />
      {branch.status === "error" ? <PortalNotice tone="error">Unable to load branch permissions.</PortalNotice>
        : branch.status !== "ready" ? <PortalNotice>Loading branch permissions…</PortalNotice>
        : !tenantPublicId || branch.role !== "administrator" ? <PortalNotice tone="warning">Only business administrators can manage payments.</PortalNotice>
        : <StorePicker key={tenantId} tenantId={tenantId} tenantPublicId={tenantPublicId} />}
    </PortalArea>
  );
}

function StorePicker({ tenantId, tenantPublicId }: { tenantId: string; tenantPublicId: string }) {
  const [catalogue, setCatalogue] = useState<Awaited<ReturnType<typeof loadStores>>>();
  const [failure, setFailure] = useState<SetupStatus>();
  const [selected, setSelected] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [dirty, setDirty] = useState(false);
  const { branch } = usePortalShell();

  useEffect(() => {
    const controller = new AbortController();
    loadStores(tenantId, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setCatalogue(data);
      const requested = new URLSearchParams(window.location.search).get("store");
      if (requested && !data.stores.some(store => store.publicId === requested)) {
        setFailure("unknown");
        return;
      }
      setSelected(requested ?? data.stores[0]?.publicId ?? "");
    }).catch(error => {
      if (!controller.signal.aborted) setFailure(errorState(error));
    });
    return () => controller.abort();
  }, [tenantId, attempt]);

  if (failure) return (
    <div className={styles.stack} lang="en">
      <PortalNotice tone="error">{failure === "unauthorized" ? "Administrator access is required." : "Unable to load the store list."}</PortalNotice>
      <button className="qos-btn" data-variant="secondary" onClick={() => {
        const url = new URL(window.location.href);
        url.searchParams.delete("store");
        window.history.replaceState(null, "", url);
        setFailure(undefined); setCatalogue(undefined); setAttempt(n => n + 1);
      }}>Try again</button>
    </div>
  );
  if (!catalogue) return <PortalNotice>Loading stores…</PortalNotice>;
  const store = catalogue.stores.find(item => item.publicId === selected);
  if (!store) return <PortalNotice>Create a storefront before setting up payments.</PortalNotice>;

  return (
    <div className={styles.stack} lang="en">
      <div className={styles.scope}>
        <PortalField label="Storefront">
          <select className="qos-select" value={selected} onChange={event => {
            if (dirty && !window.confirm("Discard unsaved changes and switch stores?")) return;
            setDirty(false);
            const url = new URL(window.location.href);
            url.searchParams.set("store", event.target.value);
            window.history.replaceState(null, "", url);
            setSelected(event.target.value);
          }}>
            {catalogue.stores.map(item => <option key={item.publicId} value={item.publicId}>{item.internalName}</option>)}
          </select>
        </PortalField>
        <div className={styles.domain}><bdi>{store.primaryHostname ?? store.publicId}</bdi></div>
      </div>
      <StoreWorkspace
        key={JSON.stringify([selected, branch.selection])}
        selection={{ tenantId, tenantPublicId, storefrontPublicId: selected }}
        store={store} onDirty={setDirty} onDenied={() => setFailure("unauthorized")}
      />
    </div>
  );
}

type WorkspaceProps = {
  selection: Selection;
  store: Store;
  onDirty: (value: boolean) => void;
  onDenied: () => void;
};

function StoreWorkspace(props: WorkspaceProps) {
  const [revision, setRevision] = useState(0);
  const [saved, setSaved] = useState<SaveResult>(false);
  return <Snapshot key={revision} {...props} saved={saved} reload={success => {
    props.onDirty(false);
    setSaved(success);
    setRevision(n => n + 1);
  }} />;
}

// Remount on scope changes before paint. A late read can never populate another store.
function Snapshot({ selection, store, onDirty, onDenied, reload, saved }: WorkspaceProps & {
  reload: (success: SaveResult) => void; saved: SaveResult;
}) {
  const [data, setData] = useState<PaymentSetup>();
  const [failure, setFailure] = useState<SetupStatus>();
  const { locale } = useStaffLocale();
  const { tenantPublicId, tenantId, storefrontPublicId } = selection;
  useEffect(() => {
    const controller = new AbortController();
    loadSetup({ tenantId, tenantPublicId, storefrontPublicId }, controller.signal).then(value => {
      if (!controller.signal.aborted) setData(value);
    }).catch(error => {
      if (!controller.signal.aborted) setFailure(errorState(error));
    });
    return () => controller.abort();
  }, [tenantId, tenantPublicId, storefrontPublicId]);

  if (!data) return (
    <div className={styles.stack}>
      <PaymentReadinessPanel selection={selection} requestStatus={failure ?? "loading"} locale={locale} />
      {failure && <button className="qos-btn" data-variant="secondary" onClick={() => reload(false)}>
        <RefreshCw size={15} aria-hidden /> Reload store
      </button>}
    </div>
  );

  return <PaymentEditor {...{ data, selection, store, onDirty, onDenied, reload, saved }} />;
}
