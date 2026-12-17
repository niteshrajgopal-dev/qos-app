import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";

import { usePortalShell } from "@/components/portal/portal-shell-context";
import { PortalBadge, PortalField, PortalNotice, PortalPanel } from "@/components/portal/workspace/PortalWorkspace";
import { useUnsavedWork } from "@/components/staff/branch-change-guard";
import type { PaymentPreview, PaymentSetup } from "@/lib/payments-settings/setup";
import { paymentReadinessCopy } from "../payment-readiness/copy";
import { CheckoutDesign } from "./CheckoutDesign";
import { Changes, ownerLabel, RouteDetails } from "./RouteDetails";
import { checkDesign, draftRequest, errorState, saveDesign, SetupError, type Selection, type Store } from "./setup-client";
import styles from "./setup.module.css";

type Action = PaymentPreview["action"] | "save";

type EditorProps = {
  selection: Selection;
  data: PaymentSetup;
  store: Store;
  onDirty: (value: boolean) => void;
  onDenied: () => void;
  reload: (saved: boolean) => void;
  saved: boolean;
};

export function PaymentEditor({ selection, data, store, onDirty, onDenied, reload, saved }: EditorProps) {
  const { branch } = usePortalShell();
  const { current, draft, publicPreview } = data;
  const { operator, scope } = current;
  const access = scope.authorizedBranches;
  const available = branch.branches.filter(b => b.status === "active" && b.currency === operator.currency.code &&
    (access.mode === "any_bound_branch" || access.locationPublicIds.includes(b.publicId)) &&
    publicPreview.locations.some(location => location.locationPublicId === b.publicId));
  const enabled = operator.registration === "registered" && available.length > 0;
  const initial = draft?.tenant ?? current.tenant;
  const originalUrls = { returnUrl: operator.returnUrl ?? "", cancelUrl: operator.cancelUrl ?? "" };
  const [location, setLocation] = useState(() => available.find(b => b.publicId === branch.selection)?.publicId ??
    (branch.selection === "all" ? available[0]?.publicId : "") ?? "");
  const [tenant, setTenant] = useState(initial);
  const [urls, setUrls] = useState(originalUrls);
  const [routes, setRoutes] = useState(!enabled);
  const [busy, setBusy] = useState<Action>();
  const [problem, setProblem] = useState<SetupError>();
  const [result, setResult] = useState<PaymentPreview>();
  const active = useRef<AbortController | null>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const dirty = JSON.stringify(tenant) !== JSON.stringify(initial);
  const pathsChanged = urls.returnUrl !== originalUrls.returnUrl || urls.cancelUrl !== originalUrls.cancelUrl;
  const selected = available.find(b => b.publicId === location);
  const canSubmit = enabled && !!selected && !busy && problem?.status !== 409;

  useEffect(() => () => active.current?.abort(), []);
  useLayoutEffect(() => { onDirty(dirty || pathsChanged); }, [dirty, pathsChanged, onDirty]);
  useEffect(() => {
    if (result || problem) feedback.current?.focus();
  }, [result, problem]);
  useEffect(() => {
    if (!dirty && !pathsChanged) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, pathsChanged]);

  function clearPreview() {
    setResult(undefined);
    if (problem?.status !== 409) setProblem(undefined);
  }

  async function run(action: Action) {
    if (!canSubmit || active.current) throw new Error("This operation is unavailable.");
    const controller = new AbortController();
    active.current = controller;
    setBusy(action);
    clearPreview();
    const input = draftRequest(data, location, tenant);
    try {
      if (action === "save") {
        await saveDesign(selection, input, controller.signal);
        if (!controller.signal.aborted) reload(true);
      } else {
        const preview = await checkDesign(selection, { ...input, action, ...urls }, controller.signal);
        if (!controller.signal.aborted) setResult(preview);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (errorState(error) === "unauthorized" || errorState(error) === "unknown") onDenied();
        else setProblem(error instanceof SetupError ? error : new SetupError("Check your connection and try again.", 0));
      }
      throw error;
    } finally {
      if (!controller.signal.aborted) setBusy(undefined);
      active.current = null;
    }
  }

  function discard() {
    setTenant(initial);
    setUrls(originalUrls);
    clearPreview();
  }

  useUnsavedWork({
    isDirty: () => dirty || pathsChanged,
    saveDraft: async () => {
      if (pathsChanged) throw new Error("URL proposals cannot be saved as a design draft.");
      await run("save");
    },
    discard,
  });

  function submit(action: Action) {
    // The shared branch guard needs a rejection. The form displays the same error inline.
    void run(action).catch(() => undefined);
  }

  return (
    <>
      <div className={styles.row}>
        <div className={styles.pills} role="group" aria-label="Payment settings">
          <button aria-pressed={!routes} onClick={() => setRoutes(false)} disabled={!enabled}>Checkout design</button>
          <button aria-pressed={routes} onClick={() => setRoutes(true)}>Route &amp; readiness</button>
        </div>
        <div className={styles.row}>
          <PortalBadge>{current.configVersion ? "Published v" + current.configVersion : "Default design"}</PortalBadge>
          {draft && <PortalBadge tone="warm">Draft v{draft.configVersion} · revision {draft.draftRevision}</PortalBadge>}
          {operator.routeVersion != null && <PortalBadge>Route v{operator.routeVersion}</PortalBadge>}
        </div>
      </div>
      <div className={styles.row}>
        {enabled ? <PortalField label="Branch for checks">
          <select className="qos-select" value={selected?.publicId ?? ""} disabled={!!busy}
            onChange={e => { setLocation(e.target.value); clearPreview(); }}>
            {!selected && <option value="">Choose an authorized branch</option>}
            {available.map(b => <option key={b.publicId} value={b.publicId}>{b.name}</option>)}
          </select>
        </PortalField> : <PortalNotice tone="warning">Connect a payment account and authorize an active branch first.</PortalNotice>}
        <button type="button" className="qos-btn" data-variant="secondary" disabled={!!busy}
          onClick={() => { if ((!dirty && !pathsChanged) || window.confirm("Discard local changes and reload this store?")) reload(false); }}>
          <RefreshCw size={15} aria-hidden /> Reload store
        </button>
      </div>
      {saved && !dirty && !pathsChanged && <PortalNotice tone="success">Design draft saved. Customers still see the published design.</PortalNotice>}
      <fieldset disabled={!!busy || !enabled} className={styles.fields}>
        <legend className={styles.sr}>{routes ? "Payment routing" : "Checkout appearance"}</legend>
        {routes
          ? <RouteDetails {...{ data, selection, urls }} update={next => { setUrls(next); clearPreview(); }}
              review={submit} canReview={canSubmit} />
          : <CheckoutDesign {...{ data, tenant }} storeName={store.internalName}
              update={next => { setTenant(next); clearPreview(); }} />}
      </fieldset>
      <div className={styles.row}>
        <div className={styles.row}>
          <button type="button" className="qos-btn" data-variant="primary" disabled={!canSubmit || !dirty || pathsChanged}
            onClick={() => submit("save")}>Save design draft</button>
          <button type="button" className="qos-btn" data-variant="secondary" disabled={!canSubmit}
            onClick={() => submit("check")}>Check sandbox setup</button>
        </div>
        <button type="button" className="qos-btn" data-variant="secondary" onClick={discard}
          disabled={!!busy || (!dirty && !pathsChanged)}>Discard changes</button>
      </div>
      {pathsChanged && <PortalNotice>URL changes are for checks only. Restore the approved URLs before saving a design.</PortalNotice>}
      {busy && <PortalNotice>{busy === "save" ? "Saving design…" : "Checking sandbox configuration…"}</PortalNotice>}
      {problem && <div ref={feedback} tabIndex={-1} role="alert"><PortalNotice tone="error">{problem.message}</PortalNotice></div>}
      {result && <PortalPanel className={styles.card}>
        <div ref={feedback} tabIndex={-1} role="status" className={styles.stack}>
          <h2 className="qosp-panel-title">{result.action === "check" ? "Sandbox configuration" :
            result.action === "rollback" ? "Rollback preview" : "Activation preview"}</h2>
          {result.issues.length ? <ul>{result.issues.map(issue => <li key={issue}>{issue}</li>)}</ul>
            : <span className={styles.method}>Local checks passed for {selected?.name}.</span>}
          <p dir="ltr" lang="en">{paymentReadinessCopy("en").providerAccessNotVerified}</p>
          <p>New orders for {store.internalName} · {ownerLabel(result.currentOwner)} → {ownerLabel(result.proposedOwner)}</p>
          {result.action !== "check" && <p>All branches authorized for this storefront are included.</p>}
          <p className={styles.hint} dir="ltr" lang="en">{paymentReadinessCopy("en").nextCheckHint}</p>
          <p className={styles.hint}>Preview only. No provider call, payment or route change. Existing attempts keep their original owner.</p>
        </div>
        <details><summary>Proposed public design · v{result.manifest.configVersion}</summary>
          <pre dir="ltr">{JSON.stringify(result.manifest, null, 2)}</pre>
        </details>
      </PortalPanel>}
      <Changes data={data} />
    </>
  );
}
