import { useEffect, useRef, useState } from "react";

import type { StaffPaymentAttemptSummary } from "@/lib/checkout/payment-refunds";
import { staffApiFetch } from "@/lib/staff/dev-fetch";
import type { StaffOrder } from "@/lib/staff/orders-view";
import { refundRequest, refundState } from "./sandbox-refund-state";
import { formatMinorCurrency } from "@/lib/staff/workspace-view";

async function readPayment(url: string, signal?: AbortSignal): Promise<StaffPaymentAttemptSummary> {
  const response = await staffApiFetch(url, { cache: "no-store", signal });
  if (!response.ok) throw new Error("Payment unavailable");
  const { paymentAttempt } = await response.json();
  if (!paymentAttempt) throw new Error("Missing payment");
  return paymentAttempt;
}

export function SandboxRefund({ tenantId, order, onRefresh }: { tenantId: string; order: StaffOrder; onRefresh?: () => void }) {
  const id = order.paymentAttemptPublicId;
  const url = `/api/tenants/${encodeURIComponent(tenantId)}/checkout/payment-attempts/${encodeURIComponent(id)}`;
  const [payment, setPayment] = useState<StaffPaymentAttemptSummary | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const locked = useRef(false);
  const [input, setInput] = useState("");
  const settled = payment?.refunds.filter((row) => row.status === "succeeded")
    .reduce((sum, row) => sum + row.amountMinor, 0) ?? 0;
  const remaining = formatMinorCurrency(order.amountMinor - settled, order.currency);
  const request = refundRequest(order, settled, input);
  const amount = request ? formatMinorCurrency(request.amountMinor, order.currency) : "—";
  const state = payment ? refundState(order, payment) : null;
  const eligible = (state === "ready" || state === "partial" || state === "retry") && !order.exception && !order.needsReconciliation;

  useEffect(() => {
    const controller = new AbortController();
    readPayment(url, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setPayment(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [url]);

  async function update(submit: boolean) {
    if (locked.current || (submit && (!confirming || !eligible || !request))) return;
    locked.current = true;
    setBusy(true);
    setConfirming(false);
    setError(false);
    try {
      if (submit) {
        const response = await staffApiFetch(url + "/refunds", {
          method: "POST",
          body: JSON.stringify(request),
        });
        if (!response.ok) throw new Error("Refund unavailable");
      }
      // A POST can return a pending or rejected refund. Only show persisted status.
      const latest = await readPayment(url);
      setPayment(latest);
      setInput("");
      onRefresh?.();
      if (submit && latest.refunds.length <= (payment?.refunds.length ?? 0) && state !== "retry") setError(true);
    } catch {
      setInput("");
      setPayment(null);
      setError(true);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  return (
    <div lang="en" dir="ltr" className="qosp-stack">
      <h3 className="qosp-panel-title">Sandbox refund</h3>
      <p role="status" className="qosp-meta-line">
        {busy ? "Updating refund status…" :
          error ? "Refund status unavailable. Check status before retrying." :
          !payment ? "Checking payment…" :
          state === "refunded" ? `Refunded ${formatMinorCurrency(settled, order.currency)}` :
          state === "pending" ? "Refund unconfirmed. Check status again before taking further action." :
          !eligible ? "Review payment and refund history before taking further action." :
          confirming ? `Refund ${amount} for ${id} to the original payment method?` :
          state === "retry" ? "Refund was not submitted. You can retry the same request." :
          "Test payment only. No real funds will move."}
      </p>
      {payment?.refunds.map((row) => (
        <p key={row.refundPublicId} className="qosp-meta-line">
          {row.refundPublicId} · {formatMinorCurrency(row.amountMinor, row.currency)} · {row.status.replaceAll("_", " ")}
        </p>
      ))}
      {!busy && !error && eligible && !confirming && state !== "retry" && (
        <label className="qosp-field">
          <span>Refund amount in AED · Leave blank for the remaining {remaining}</span>
          <input className="qos-input" inputMode="decimal" value={input} aria-invalid={!request}
            onChange={(event) => setInput(event.target.value)} placeholder="Full balance" />
          {!request && <span role="alert">Enter a positive amount up to {remaining} with at most two decimal places.</span>}
        </label>
      )}
      <div className="qosp-toolbar">
        {!busy && !error && eligible && (
          confirming ? (
            <>
              <button type="button" className="qos-btn" onClick={() => update(true)}>
                Confirm refund of {amount}
              </button>
              <button type="button" className="qos-btn" data-variant="secondary" onClick={() => setConfirming(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" className="qos-btn" disabled={!request} onClick={() => setConfirming(true)}>
              Refund {amount}
            </button>
          )
        )}
        {!confirming && (payment || error) && (
          <button type="button" className="qos-btn" data-variant="secondary" disabled={busy} onClick={() => update(false)}>
            Check refund status
          </button>
        )}
      </div>
    </div>
  );
}
