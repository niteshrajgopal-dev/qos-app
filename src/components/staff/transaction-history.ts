import { isPaidOrder, type StaffOrder } from "../../lib/staff/orders-view";

export function matchesRefund(order: StaffOrder, filter: string) {
  const amounts = order.refunds;
  if (filter === "any") return true;
  if (!amounts) return false;
  switch (filter) {
    case "pending": return amounts.pendingMinor > 0;
    case "failed": return amounts.failedCount > 0;
    case "partial": return amounts.refundedMinor > 0 && amounts.refundedMinor < order.amountMinor;
    case "full": return amounts.refundedMinor > 0 && amounts.refundedMinor === order.amountMinor;
    default: return false;
  }
}

export function inHistoryRange(createdAt: string, start: string, end: string) {
  if (!start && !end) return true;
  const timestamp = Date.parse(createdAt);
  if (!Number.isFinite(timestamp)) return false;
  const day = new Date(timestamp).toISOString().slice(0, 10);
  return (!start || day >= start) && (!end || day <= end);
}

function cell(value: string | number) {
  const raw = String(value);
  const safe = typeof value === "string" && /^\s*[=+@-]/u.test(raw) ? "'" + raw : raw;
  return '"' + safe.replaceAll('"', '""') + '"';
}

// Only public references and transaction fields belong in this extract.
export function transactionCsv(orders: StaffOrder[]) {
  const columns = ["Payment reference", "Branch reference", "Created UTC", "Paid UTC", "Owner",
    "Mode", "Payment status", "Exception", "Currency", "Attempt minor", "Refunded minor",
    "Pending minor", "Failed refunds", "Net minor"];
  const rows = orders.map((order) => {
    const { refundedMinor = 0, pendingMinor = 0, failedCount = 0 } = order.refunds ?? {};
    return [order.paymentAttemptPublicId, order.locationPublicId, order.createdAt, order.paidAt ?? "",
      order.processingOwner, order.providerMode, order.paymentStatus, order.exception ?? "", order.currency,
      order.amountMinor, refundedMinor, pendingMinor, failedCount,
      isPaidOrder(order) ? order.amountMinor - refundedMinor : ""];
  });
  return [columns, ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
}

export function downloadTransactions(orders: StaffOrder[]) {
  const blob = new Blob(["\uFEFF", transactionCsv(orders)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "transactions-" + new Date().toISOString().slice(0, 10) + ".csv";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
