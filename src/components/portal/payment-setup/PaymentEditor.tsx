import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";

import { usePortalShell } from "@/components/portal/portal-shell-context";
import { PortalBadge, PortalField, PortalNotice } from "@/components/portal/workspace/PortalWorkspace";
import { useUnsavedWork } from "@/components/staff/branch-change-guard";
import { useStaffLocale } from "@/components/staff/StaffLocaleProvider";
import type { PaymentPreview, PaymentSetup } from "@/lib/payments-settings/setup";
import { CheckoutDesign } from "./CheckoutDesign";
import { Changes, RouteDetails, ownerLabel } from "./RouteDetails";
import { SetupPreview } from "./SetupPreview";
import { applyRoute, type SaveResult, checkDesign, checkServiceAccess, draftRequest, errorState, publishDesign, reviewableDesign, saveDesign, SetupError, type Selection, type Store } from "./setup-client";
import styles from "./setup.module.css";

type Action = PaymentPreview["action"] | "save" | "publish" | "access" | "provider" | "switch";

type EditorProps = {
  selection: Selection;
  data: PaymentSetup;
  store: Store;
  onDirty: (value: boolean) => void;
  onDenied: () => void;
  reload: (saved: SaveResult) => void;
  saved: SaveResult;
};

export function PaymentEditor({ selection, data, store, onDirty, onDenied, reload, saved }: EditorProps) {
  const { locale } = useStaffLocale();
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
  const [routes, setRoutes] = useState(!enabled || typeof saved === "object");
  const [busy, setBusy] = useState<Action>();
  const [problem, setProblem] = useState<SetupError>();
  const [accessResult, setAccessResult] = useState<Awaited<ReturnType<typeof checkServiceAccess>>>();
  const [result, setResult] = useState<PaymentPreview>();
  const active = useRef<AbortController | null>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const dirty = JSON.stringify(tenant) !== JSON.stringify(initial);
  const pathsChanged = urls.returnUrl !== originalUrls.returnUrl || urls.cancelUrl !== originalUrls.cancelUrl;
  const selected = available.find(b => b.publicId === location);
  const canSubmit = enabled && !!selected && !busy && problem?.status !== 409;

  const change = result && result.action !== "check" && result.approval && !result.issues.length &&
    result.routeVersion === operator.routeVersion && result.currentOwner === operator.processingOwner &&
    result.currentOwner !== result.proposedOwner && result.locationPublicId === location &&
    result.proposedOwner === (result.action === "activate" ? "payments_service" : "legacy_qos") &&
    !pathsChanged && !dirty && routes
    ? { action: result.action, approval: result.approval, owner: result.proposedOwner } : null;

  const reviewed = draft && !pathsChanged && !dirty && result?.action === "check" &&
    result.locationPublicId === location && result.issues.length === 0 &&
    result.manifest.configVersion === draft.configVersion && result.expectedDraftRevision === draft.draftRevision;
  const supported = draft && reviewableDesign(draft.tenant) && reviewableDesign(current.tenant);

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
    setAccessResult(undefined);
    if (problem?.status !== 409) setProblem(undefined);
  }

  async function run(action: Action) {
    if (!canSubmit || active.current) throw new Error("This operation is unavailable.");
    if (action === "publish" && (!reviewed || !supported || !draft || !window.confirm(
      "Publish checkout design v" + draft.configVersion + " (revision " + draft.draftRevision + ") for " +
      store.internalName + " (" + selection.storefrontPublicId + ") across all branches? Payment routing stays unchanged."
    ))) return;
    if (action === "switch" && (!change || !window.confirm(
      "Switch new orders for " + store.internalName + " (" + selection.storefrontPublicId + ") across all authorized branches from " +
      ownerLabel(operator.processingOwner) + " to " + ownerLabel(change.owner) + "? Existing payments, refunds and the checkout design stay unchanged."
    ))) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(action);
    clearPreview();
    const input = draftRequest(data, location, tenant);
    try {
      if (action === "switch") {
        if (!change) return;
        const routeVersion = await applyRoute(selection, {
          action: change.action, approvalId: change.approval.id, basis: input.basis,
          expectedDraftRevision: input.expectedDraftRevision,
        }, controller.signal);
        if (!controller.signal.aborted) reload({ routeVersion, processingOwner: change.owner });
      } else if (action === "access" || action === "provider") {
        const access = await checkServiceAccess(selection, data, controller.signal, action === "provider");
        if (!controller.signal.aborted) setAccessResult(access);
      } else if (action === "publish") {
        if (!draft) return;
        await publishDesign(selection, data, location, controller.signal);
        if (!controller.signal.aborted) reload(draft.configVersion);
      } else if (action === "save") {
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
      {typeof saved === "object" && (operator.routeVersion === saved.routeVersion && operator.processingOwner === saved.processingOwner
        ? <PortalNotice tone="success">Route v{saved.routeVersion} confirmed. New orders use {ownerLabel(saved.processingOwner)}.</PortalNotice>
        : <PortalNotice tone="warning">The route changed again. Review the current owner and history.</PortalNotice>)}
      {typeof saved === "number" && !dirty && !pathsChanged && (
        current.configVersion === saved
          ? <PortalNotice tone="success">Checkout design v{saved} published. Payment routing is unchanged.</PortalNotice>
          : <PortalNotice tone="warning">The store now reports design v{current.configVersion}. Review the publication history.</PortalNotice>
      )}
      {saved === true && !dirty && !pathsChanged && <PortalNotice tone="success">Design draft saved. Customers still see the published design.</PortalNotice>}
      <fieldset disabled={!!busy || !enabled} className={styles.fields}>
        <legend className={styles.sr}>{routes ? "Payment routing" : "Checkout appearance"}</legend>
        {routes
          ? <RouteDetails {...{ data, selection, urls, accessResult }} update={next => { setUrls(next); clearPreview(); }}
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
      {draft && !dirty && !pathsChanged && !busy && !result && !problem && (
        <PortalNotice>Check sandbox setup to review this saved draft for publication across all branches.</PortalNotice>
      )}
      {busy && <PortalNotice>{busy === "switch" ? "Switching new orders…" : busy === "provider" ? "Checking Stripe sandbox read access…" : busy === "access" ? "Checking Payments read access…" : busy === "publish" ? "Publishing checkout design…" : busy === "save" ? "Saving design…" : "Checking sandbox configuration…"}</PortalNotice>}
      {problem && <div ref={feedback} tabIndex={-1} role="alert"><PortalNotice tone="error">{problem.message}</PortalNotice></div>}
      {result && <div ref={feedback} tabIndex={-1}>
        <SetupPreview
          selection={selection}
          data={data}
          result={result}
          storeName={store.internalName}
          branchName={selected?.name ?? ""}
          locationPublicId={selected?.publicId}
          locale={locale}
        />
        {result.action !== "check" && !result.approval && (
          <PortalNotice>Ask the payment operator to approve this change for your account and route v{operator.routeVersion}, then preview again.</PortalNotice>
        )}
        {result.action !== "check" && dirty && <PortalNotice>Save or discard your design edits before switching.</PortalNotice>}
        {change && <div className={styles.stack}>
          <p>Approval expires {new Date(change.approval.expiresAt).toLocaleString()}. Route v{operator.routeVersion} will change for new orders across all authorized branches. Your design stays unchanged.</p>
          <button type="button" className="qos-btn" data-variant="primary" disabled={!canSubmit}
            onClick={() => submit("switch")}>{change.action === "activate" ? "Activate Payments for new orders" : "Roll back new orders to QOS"}</button>
        </div>}
        {reviewed && (supported
          ? <div className={styles.row}>
              <span>This design applies to all branches of {store.internalName}. Payment routing stays unchanged.</span>
              <button type="button" className="qos-btn" data-variant="primary" disabled={!canSubmit}
                onClick={() => submit("publish")}>Publish checkout design</button>
            </div>
          : <PortalNotice tone="warning">This design includes payment methods or copy outside this editor. Review the full settings before publication.</PortalNotice>)}
      </div>}
      <Changes data={data} />
    </>
  );
}
