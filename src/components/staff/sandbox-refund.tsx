import { useEffect, useRef, useState } from "react";

import type { StaffPaymentAttemptSummary } from "@/lib/checkout/payment-refunds";
import { staffApiFetch } from "@/lib/staff/dev-fetch";
import type { StaffOrder } from "@/lib/staff/orders-view";
import { fullRefundRequest, refundState } from "@/lib/staff/sandbox-refund";
import { formatMinorCurrency } from "@/lib/staff/workspace-view";

async function readPayment(url: string, signal?: AbortSignal): Promise<StaffPaymentAttemptSummary> {
  const response = await staffApiFetch(url, { cache: "no-store", signal });
  if (!response.ok) throw new Error("Payment unavailable");
  const { paymentAttempt } = await response.json();
  if (!paymentAttempt) throw new Error("Missing payment");
  return paymentAttempt;
}

export function SandboxRefund({ tenantId, order }: { tenantId: string; order: StaffOrder }) {
  const id = order.paymentAttemptPublicId;
  const url = `/api/tenants/${encodeURIComponent(tenantId)}/checkout/payment-attempts/${encodeURIComponent(id)}`;
  const [payment, setPayment] = useState<StaffPaymentAttemptSummary | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const locked = useRef(false);
  const amount = formatMinorCurrency(order.amountMinor, order.currency);
  const state = payment ? refundState(order, payment) : null;
  const eligible = (state === "ready" || state === "retry") && !order.exception && !order.needsReconciliation;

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
    if (locked.current || (submit && (!confirming || !eligible))) return;
    locked.current = true;
    setBusy(true);
    setConfirming(false);
    setError(false);
    try {
      if (submit) {
        const response = await staffApiFetch(url + "/refunds", {
          method: "POST",
          body: JSON.stringify(fullRefundRequest(order)),
        });
        if (!response.ok) throw new Error("Refund unavailable");
      }
      // A POST can return a pending or rejected refund. Only show persisted status.
      const latest = await readPayment(url);
      setPayment(latest);
      if (submit && latest.refunds.length === 0) setError(true);
    } catch {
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
          state === "refunded" ? `Refunded ${amount} · ${payment.refunds[0].refundPublicId}` :
          state === "pending" ? "Refund unconfirmed. Check status again before taking further action." :
          !eligible ? "Review payment and refund history before taking further action." :
          confirming ? `Refund the full ${amount} for ${id} to the original payment method?` :
          state === "retry" ? "Refund was not submitted. You can retry the same request." :
          "Test payment only. No real funds will move."}
      </p>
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
            <button type="button" className="qos-btn" onClick={() => setConfirming(true)}>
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
