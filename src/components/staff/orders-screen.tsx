"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { usePortalShell, type PortalBranchState } from "@/components/portal/portal-shell-context";
import {
  PortalArea,
  PortalBadge,
  PortalNotice,
  PortalPageHeader,
  PortalPanel,
  PortalSearchField,
} from "@/components/portal/workspace/PortalWorkspace";
import { useStaffLocale } from "@/components/staff/StaffLocaleProvider";
import { staffApiFetch } from "@/lib/staff/dev-fetch";
import { isolateText } from "@/lib/staff/branch-copy";
import { ALL_BRANCHES } from "@/lib/staff/branch-selection";
import { canShowRefund } from "./sandbox-refund-state";
import { SandboxRefund } from "./sandbox-refund";
import { downloadTransactions, inHistoryRange, matchesRefund } from "./transaction-history";
import { ORDERS_COPY } from "@/lib/staff/orders-copy";
import {
  refundLabel,
  isExceptionOrder,
  isPaidOrder,
  type StaffOrder,
  type StaffOrderException,
  type StaffOrdersSummary,
} from "@/lib/staff/orders-view";
import { staffUiCopy } from "@/lib/staff/locale";
import { isOverlayDismissKey } from "@/lib/staff/overlay";
import { formatMinorCurrency } from "@/lib/staff/workspace-view";

function En({ children }: { children: ReactNode }) {
  return (
    <span dir="ltr" lang="en">
      {children}
    </span>
  );
}

const DETAILS_ID = "qos-order-details";

function exceptionLabel(exception: StaffOrderException) {
  if (exception === "needs_reconciliation") return ORDERS_COPY.needsReconciliation;
  if (exception === "duplicate_payment") return ORDERS_COPY.duplicatePayment;
  if (exception === "payment_failed") return ORDERS_COPY.paymentFailed;
  return ORDERS_COPY.paymentUnknown;
}

function paymentLabel(order: StaffOrder) {
  if (order.processingOwner === "payments_service") return ORDERS_COPY.paymentsService;
  return order.providerMode === "fixture" ? ORDERS_COPY.legacyFixture : ORDERS_COPY.legacyStripe;
}

function statusLabel(order: StaffOrder) {
  if (order.exception) return exceptionLabel(order.exception);
  const refund = refundLabel(order);
  if (refund) return refund;
  switch (order.paymentStatus) {
    case "succeeded":
      return ORDERS_COPY.paid;
    case "failed":
      return ORDERS_COPY.failed;
    case "unknown":
      return ORDERS_COPY.unknown;
    case "expired":
      return ORDERS_COPY.expired;
    case "cancelled":
      return ORDERS_COPY.cancelled;
    case "provider_handoff":
    case "pending":
      return ORDERS_COPY.pending;
    default:
      return ORDERS_COPY.processing;
  }
}

function statusTone(order: StaffOrder): "positive" | "warm" | "neutral" | "danger" {
  if (order.exception || refundLabel(order) === "Refund failed") return "danger";
  if (order.refunds?.pendingMinor) return "warm";
  if (order.refunds?.refundedMinor) return "neutral";
  if (order.paymentStatus === "succeeded") return "positive";
  if (order.paymentStatus === "failed" || order.paymentStatus === "unknown") return "danger";
  if (order.paymentStatus === "pending" || order.paymentStatus === "provider_handoff") return "warm";
  return "neutral";
}

function formatWhen(iso: string) {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" }).format(parsed);
}

function matchesQuery(order: StaffOrder, query: string) {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return [
    order.paymentAttemptPublicId,
    order.customerName,
    order.customerEmail,
    order.locationName,
  ]
    .join(" ")
    .toLocaleLowerCase()
    .includes(needle);
}

export function filterStaffOrders(orders: StaffOrder[], query: string, filter: string) {
  return orders.filter((order) => {
    if (!matchesQuery(order, query)) return false;
    if (filter === "paid") return isPaidOrder(order);
    if (filter === "exceptions") return isExceptionOrder(order);
    return true;
  });
}

export function ordersEmptyCopy(loadedCount: number, visibleCount: number, allBranches: boolean) {
  if (loadedCount > 0 && visibleCount === 0) return ORDERS_COPY.noMatching;
  return allBranches ? ORDERS_COPY.emptyAll : ORDERS_COPY.empty;
}

type OrdersPageBody = {
  orders?: StaffOrder[];
  summary?: StaffOrdersSummary | null;
  nextCursor?: string | null;
  error?: string;
};

type LoadedOrders = {
  key: string;
  orders: StaffOrder[] | null;
  summary: StaffOrdersSummary | null;
  nextCursor: string | null;
  error: string | null;
};

function ordersUrl(tenantId: string, selection: string, cursor?: string) {
  const params = new URLSearchParams({ branch: selection });
  if (cursor) params.set("cursor", cursor);
  return `/api/tenants/${encodeURIComponent(tenantId)}/staff/orders?${params.toString()}`;
}

export function OrdersScreen({ report = false }: { report?: boolean } = {}) {
  const [revision, setRevision] = useState(0);
  const { tenantId, branch } = usePortalShell();
  const requestKey =
    branch.status === "ready" && branch.selection ? `${tenantId}:${branch.selection}` : null;
  const [loaded, setLoaded] = useState<LoadedOrders>({
    key: "",
    orders: null,
    summary: null,
    nextCursor: null,
    error: null,
  });
  const [more, setMore] = useState({ key: "", loading: false, error: false });

  useEffect(() => {
    if (!requestKey || !branch.selection) {
      return;
    }
    const controller = new AbortController();
    staffApiFetch(ordersUrl(tenantId, branch.selection), { signal: controller.signal })
      .then(async (response) => {
        const body = (await response.json()) as OrdersPageBody;
        if (controller.signal.aborted) return;
        if (!response.ok) {
          setLoaded({ key: requestKey, orders: null, summary: null, nextCursor: null, error: body.error ?? "denied" });
          return;
        }
        setLoaded({
          key: requestKey,
          orders: body.orders ?? [],
          summary: body.summary ?? null,
          nextCursor: body.nextCursor ?? null,
          error: null,
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setLoaded({ key: requestKey, orders: null, summary: null, nextCursor: null, error: "denied" });
        }
      });
    return () => controller.abort();
  }, [requestKey, tenantId, branch.selection, revision]);

  const current = loaded.key === requestKey ? loaded : null;
  const nextCursor = current?.nextCursor ?? null;
  const loadMore = useCallback(() => {
    if (!requestKey || !branch.selection || !nextCursor) return;
    const key = requestKey;
    setMore({ key, loading: true, error: false });
    staffApiFetch(ordersUrl(tenantId, branch.selection, nextCursor))
      .then(async (response) => {
        if (!response.ok) throw new Error("denied");
        const body = (await response.json()) as OrdersPageBody;
        // A branch switch while this page loaded leaves the new branch alone.
        setLoaded((previous) =>
          previous.key !== key || previous.nextCursor !== nextCursor
            ? previous
            : {
                ...previous,
                orders: [...(previous.orders ?? []), ...(body.orders ?? [])],
                nextCursor: body.nextCursor ?? null,
              },
        );
        setMore({ key, loading: false, error: false });
      })
      .catch(() => setMore({ key, loading: false, error: true }));
  }, [requestKey, tenantId, branch.selection, nextCursor]);

  const moreState = more.key === requestKey ? more : null;
  return (
    <OrdersScreenView
      report={report}
      onRefresh={() => setRevision((value) => value + 1)}
      refundTenantId={report ? undefined : tenantId}
      branch={branch}
      orders={current?.orders ?? null}
      summary={current?.summary ?? null}
      error={current?.error ?? null}
      hasMore={nextCursor !== null}
      loadingMore={moreState?.loading ?? false}
      loadMoreError={moreState?.error ?? false}
      onLoadMore={loadMore}
    />
  );
}

export function OrdersScreenView({
  report = false,
  onRefresh,
  refundTenantId,
  branch,
  orders,
  summary,
  error,
  hasMore = false,
  loadingMore = false,
  loadMoreError = false,
  onLoadMore,
}: {
  refundTenantId?: string;
  report?: boolean;
  onRefresh?: () => void;
  branch: PortalBranchState;
  orders: StaffOrder[] | null;
  /** Whole-scope totals; the loaded rows may be only the first pages. */
  summary: StaffOrdersSummary | null;
  error: string | null;
  hasMore?: boolean;
  loadingMore?: boolean;
  loadMoreError?: boolean;
  onLoadMore?: () => void;
}) {
  const { locale } = useStaffLocale();
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const invalidPeriod = Boolean(fromDate && toDate && fromDate > toDate);
  const [refundFilter, setRefundFilter] = useState("any");
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const visible = useMemo(
    () => filterStaffOrders(orders ?? [], query, filter)
      .filter((row) => !report || (matchesRefund(row, refundFilter) && inHistoryRange(row.createdAt, fromDate, toDate))),
    [filter, orders, query, report, refundFilter, fromDate, toDate],
  );

  const selected = visible.find((order) => order.paymentAttemptPublicId === selectedId) ?? null;
  const orderButtons = useRef(new Map<string, HTMLButtonElement>());
  const closeDetails = useCallback(() => {
    if (selectedId) orderButtons.current.get(selectedId)?.focus();
    setSelectedId(null);
  }, [selectedId]);
  const allBranches = branch.selection === ALL_BRANCHES;
  // Amounts in different currencies are never added together.
  const revenue = summary?.revenue.length
    ? summary.revenue
    : [{ currency: branch.baseCurrency ?? "AED", amountMinor: 0 }];

  return (
    <PortalArea>
      <PortalPageHeader
        title={staffUiCopy(locale, report ? "reports" : "orders")}
        description={<En>{allBranches ? ORDERS_COPY.subtitleAll : ORDERS_COPY.subtitle}</En>}
      />
      <div className="qosp-stack">
        {branch.status === "error" ? (
          <PortalNotice tone="error">
            <En>{ORDERS_COPY.loadError}</En>
          </PortalNotice>
        ) : branch.status !== "ready" ? (
          <PortalNotice>
            <En>{ORDERS_COPY.loading}</En>
          </PortalNotice>
        ) : !branch.selection ? (
          <PortalNotice tone="info">
            <En>{ORDERS_COPY.noBranch}</En>
          </PortalNotice>
        ) : error ? (
          <PortalNotice tone="error">
            <En>{ORDERS_COPY.loadError}</En>
          </PortalNotice>
        ) : orders === null || summary === null ? (
          <PortalNotice>
            <En>{ORDERS_COPY.loading}</En>
          </PortalNotice>
        ) : (
          <>
            {report && (
              <PortalPanel>
                <div className="qosp-panel-body qosp-stack" lang="en" dir="ltr">
                  <div className="qosp-toolbar">
                    <h2 className="qosp-panel-title">Payment and refund report</h2>
                    <button type="button" className="qos-btn" data-variant="secondary" onClick={onRefresh}>Refresh</button>
                  </div>
                  <p className="qosp-meta-line">All dates for the selected branches. Net receipts deduct completed refunds only. Duplicate and unreconciled payments are excluded.</p>
                  {!summary.financials?.length ? <p>No settled payments in this selection.</p> : summary.financials.map((row) => (
                    <div className="qosp-stack" key={row.currency}>
                      <div className="qosp-stats-grid">
                        {([["Gross payments", row.grossMinor], ["Completed refunds", row.refundedMinor],
                          ["Refunds pending", row.pendingMinor], ["Net receipts", row.netMinor]] as const).map(([name, value]) => (
                          <div className="qosp-stat qosp-glass" key={name}>
                            <span className="qosp-stat-label">{name}</span>
                            <strong className="qosp-stat-value">{formatMinorCurrency(value, row.currency)}</strong>
                          </div>
                        ))}
                      </div>
                      <p className="qosp-meta-line">{row.fullCount} refunded · {row.partialCount} partially refunded · {row.pendingCount} with pending refunds · {row.failedCount} failed refund attempts</p>
                    </div>
                  ))}
                </div>
              </PortalPanel>
            )}
            {!report && <div className="qosp-stats-grid">
              <div className="qosp-stat qosp-glass">
                <span className="qosp-stat-label"><En>{ORDERS_COPY.revenue}</En></span>
                <strong className="qosp-stat-value">
                  {revenue.map((total) => (
                    <bdi key={total.currency} dir="ltr" style={{ display: "block" }}>
                      {formatMinorCurrency(total.amountMinor, total.currency)}
                    </bdi>
                  ))}
                </strong>
                <small className="qosp-stat-sub">
                  <En>{revenue.length > 1 ? ORDERS_COPY.revenueSubMulti : ORDERS_COPY.revenueSub}</En>
                </small>
              </div>
              <div className="qosp-stat qosp-glass">
                <span className="qosp-stat-label">{staffUiCopy(locale, "orders")}</span>
                <strong className="qosp-stat-value"><bdi dir="ltr">{String(summary.paidOrders)}</bdi></strong>
                <small className="qosp-stat-sub">
                  <En>{allBranches ? ORDERS_COPY.ordersSubAll : ORDERS_COPY.ordersSub}</En>
                </small>
              </div>
              <div className="qosp-stat qosp-glass">
                <span className="qosp-stat-label"><En>{ORDERS_COPY.exceptions}</En></span>
                <strong className="qosp-stat-value"><bdi dir="ltr">{String(summary.exceptions)}</bdi></strong>
                <small className="qosp-stat-sub"><En>{ORDERS_COPY.exceptionsSub}</En></small>
              </div>
            </div>}
            <PortalPanel>
              <div className="qosp-panel-body qosp-inventory-filters">
                <div className="qosp-filter-tabs" role="group" lang="en" dir="ltr" aria-label={ORDERS_COPY.allAttempts}>
                  {(
                    [
                      { id: "all", label: ORDERS_COPY.allAttempts, count: summary.attempts },
                      { id: "paid", label: ORDERS_COPY.paid, count: summary.paidOrders },
                      { id: "exceptions", label: ORDERS_COPY.exceptions, count: summary.exceptions },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      className="qosp-filter-tab"
                      aria-pressed={filter === tab.id}
                      onClick={() => setFilter(tab.id)}
                    >
                      <En>{tab.label}</En>
                      <span className="qosp-filter-count">{tab.count}</span>
                    </button>
                  ))}
                </div>
                <div className="qosp-field" dir="ltr" lang="en">
                  <span className="qosp-field-label" aria-hidden="true">
                    {ORDERS_COPY.search}
                  </span>
                  <PortalSearchField
                    label={ORDERS_COPY.search}
                    placeholder={ORDERS_COPY.searchPlaceholder}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </div>
              </div>
              {report && (
                <div className="qosp-panel-body qosp-stack" lang="en" dir="ltr">
                  <div className="qosp-toolbar">
                    <label className="qosp-field">
                      <span className="qosp-field-label">Created from (UTC)</span>
                      <input type="date" className="qos-input" value={fromDate} max={toDate || undefined}
                        onChange={(event) => setFromDate(event.target.value)} />
                    </label>
                    <label className="qosp-field">
                      <span className="qosp-field-label">Through (UTC)</span>
                      <input type="date" className="qos-input" value={toDate} min={fromDate || undefined}
                        onChange={(event) => setToDate(event.target.value)} />
                    </label>
                    <label className="qosp-field">
                      <span className="qosp-field-label">Refund history</span>
                      <select className="qos-input" value={refundFilter}
                        onChange={(event) => setRefundFilter(event.target.value)}>
                        <option value="any">All transactions</option>
                        <option value="pending">Pending refunds</option>
                        <option value="partial">Partially refunded</option>
                        <option value="full">Fully refunded</option>
                        <option value="failed">Failed refund attempts</option>
                      </select>
                    </label>
                    <button type="button" className="qos-btn" data-variant="secondary"
                      disabled={hasMore || orders.length !== summary.attempts || loadingMore || !visible.length || invalidPeriod}
                      onClick={() => downloadTransactions(visible)}>
                      Export matching rows as CSV
                    </button>
                  </div>
                  {invalidPeriod && <p role="alert">The end date must be on or after the start date.</p>}
                  <p role="status" className="qosp-meta-line">
                    {visible.length} matching transactions among {orders.length} loaded. Filters leave branch totals unchanged.
                    {hasMore ? " Load all pages before exporting." : orders.length !== summary.attempts ? " Refresh to reload the complete history." : " CSV amounts use minor units (100 fils = 1 AED). Blank net amounts are excluded from receipts."}
                  </p>
                </div>
              )}
              {visible.length === 0 ? (
                <div className="qosp-panel-body">
                  <PortalNotice tone="info">
                    <En>{ordersEmptyCopy(orders.length, visible.length, allBranches)}</En>
                  </PortalNotice>
                  {orders.length === 0 ? (
                    <p className="qosp-meta-line">
                      <En>{ORDERS_COPY.emptyHint}</En>
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="qos-table-wrap qosp-panel-body">
                  <table className="qos-table" data-density="dense">
                    <caption className="sr-only">
                      <En>{ORDERS_COPY.allAttempts}</En>
                    </caption>
                    <thead>
                      <tr>
                        <th><En>{ORDERS_COPY.order}</En></th>
                        <th><En>{ORDERS_COPY.customer}</En></th>
                        <th><En>{ORDERS_COPY.channel}</En></th>
                        <th><En>{ORDERS_COPY.location}</En></th>
                        <th><En>{ORDERS_COPY.fulfilment}</En></th>
                        <th><En>{ORDERS_COPY.status}</En></th>
                        <th><En>{ORDERS_COPY.payment}</En></th>
                        <th data-numeric="true"><En>{ORDERS_COPY.amount}</En></th>
                        <th><En>{ORDERS_COPY.time}</En></th>
                      </tr>
                    </thead>
                    <tbody>
                      {visible.map((order) => (
                        <tr
                          key={order.paymentAttemptPublicId}
                          data-exception={isExceptionOrder(order) ? "true" : undefined}
                          data-selected={selected?.paymentAttemptPublicId === order.paymentAttemptPublicId ? "true" : undefined}
                        >
                          <td>
                            <button
                              type="button"
                              className="qosp-text-link"
                              aria-expanded={selected?.paymentAttemptPublicId === order.paymentAttemptPublicId}
                              aria-controls={DETAILS_ID}
                              ref={(element) => {
                                if (element) orderButtons.current.set(order.paymentAttemptPublicId, element);
                                else orderButtons.current.delete(order.paymentAttemptPublicId);
                              }}
                              onClick={() =>
                                setSelectedId(
                                  selected?.paymentAttemptPublicId === order.paymentAttemptPublicId
                                    ? null
                                    : order.paymentAttemptPublicId,
                                )
                              }
                            >
                              <bdi dir="ltr">{order.paymentAttemptPublicId}</bdi>
                            </button>
                          </td>
                          <td>
                            {isolateText(order.customerName)}
                            <div className="qos-card-sub">
                              <bdi dir="ltr">{order.customerEmail}</bdi>
                            </div>
                          </td>
                          <td><En>{ORDERS_COPY.onlineStore}</En></td>
                          <td>{isolateText(order.locationName)}</td>
                          <td>
                            <En>{order.fulfilment === "delivery" ? ORDERS_COPY.delivery : ORDERS_COPY.collection}</En>
                          </td>
                          <td>
                            <PortalBadge tone={statusTone(order)} wrap>
                              <En>{statusLabel(order)}</En>
                            </PortalBadge>
                            {order.refunds && (order.refunds.refundedMinor > 0 || order.refunds.pendingMinor > 0) ? (
                              <div className="qos-card-sub" dir="ltr" lang="en">
                                {order.refunds.refundedMinor > 0 && <div>Refunded {formatMinorCurrency(order.refunds.refundedMinor, order.currency)}</div>}
                                {order.refunds.pendingMinor > 0 && <div>Pending {formatMinorCurrency(order.refunds.pendingMinor, order.currency)}</div>}
                              </div>
                            ) : null}
                          </td>
                          <td>
                            <En>{paymentLabel(order)}</En>
                          </td>
                          <td data-numeric="true">
                            <bdi dir="ltr">{formatMinorCurrency(order.amountMinor, order.currency)}</bdi>
                          </td>
                          <td>
                            <bdi dir="ltr">{formatWhen(order.paidAt ?? order.createdAt)}</bdi>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {orders.length < summary.attempts ? (
                <div className="qosp-panel-body qosp-toolbar">
                  <p className="qosp-meta-line">
                    <En>
                      {ORDERS_COPY.loadedCount
                        .replace("{shown}", String(orders.length))
                        .replace("{total}", String(summary.attempts))}
                    </En>
                  </p>
                  {hasMore && onLoadMore ? (
                    <button
                      type="button"
                      className="qos-btn"
                      data-variant="secondary"
                      data-size="sm"
                      disabled={loadingMore}
                      onClick={onLoadMore}
                    >
                      <En>{loadingMore ? ORDERS_COPY.loading : ORDERS_COPY.loadMore}</En>
                    </button>
                  ) : null}
                </div>
              ) : null}
              {loadMoreError ? (
                <div className="qosp-panel-body">
                  <PortalNotice tone="error">
                    <En>{ORDERS_COPY.loadMoreError}</En>
                  </PortalNotice>
                </div>
              ) : null}
            </PortalPanel>
            {selected ? <OrderDetails onRefresh={onRefresh} order={selected} onClose={closeDetails} refundTenantId={canShowRefund(branch.role, selected) ? refundTenantId : undefined} /> : null}
          </>
        )}
      </div>
    </PortalArea>
  );
}

/* On narrow screens the panel sits below a wide table, so opening an order
   scrolls it into view and moves focus to it. */
export function OrderDetails({ order, onClose, refundTenantId, onRefresh }: {
  onRefresh?: () => void;
  order: StaffOrder;
  onClose: () => void;
  refundTenantId?: string;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = panel.current;
    if (!element) return;
    element.scrollIntoView({ behavior: "smooth", block: "nearest" });
    element.focus({ preventScroll: true });
  }, [order.paymentAttemptPublicId]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!isOverlayDismissKey(event.key)) return;
      event.preventDefault();
      onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <section
      ref={panel}
      id={DETAILS_ID}
      tabIndex={-1}
      aria-labelledby={`${DETAILS_ID}-title`}
    >
      <PortalPanel>
        <div className="qosp-panel-body qosp-stack">
          <div className="qosp-toolbar">
            <h2 className="qosp-panel-title" id={`${DETAILS_ID}-title`}>
              <En>{ORDERS_COPY.details}</En>
              {" "}
              <bdi dir="ltr">{order.paymentAttemptPublicId}</bdi>
            </h2>
            <button type="button" className="qos-btn" data-variant="secondary" data-size="sm" onClick={onClose}>
              <En>{ORDERS_COPY.close}</En>
            </button>
          </div>
          <p className="qosp-meta-line">
            <En>{ORDERS_COPY.customer}</En>
            {": "}
            {isolateText(order.customerName)}
            {" · "}
            <bdi dir="ltr">{order.customerEmail}</bdi>
          </p>
          <p className="qosp-meta-line">
            <En>{ORDERS_COPY.location}</En>
            {": "}
            {isolateText(order.locationName)}
            {" · "}
            <En>{order.fulfilment === "delivery" ? ORDERS_COPY.delivery : ORDERS_COPY.collection}</En>
          </p>
          <p className="qosp-meta-line">
            <En>{ORDERS_COPY.payment}</En>
            {": "}
            <En>{statusLabel(order)}</En>
            {" · "}
            <En>{paymentLabel(order)}</En>
          </p>
          <h3 className="qosp-panel-title">
            <En>{ORDERS_COPY.items}</En>
          </h3>
          <ul className="qosp-branch-list">
            {order.lines.map((line, index) => (
              <li key={`${line.displayNameEn}-${index}`} className="qosp-branch-row">
                <span>
                  <bdi dir="ltr">{line.quantity}</bdi>
                  {" × "}
                  <En>{line.displayNameEn}</En>
                </span>
                <span>
                  <bdi dir="ltr">{formatMinorCurrency(line.lineTotalMinor, order.currency)}</bdi>
                </span>
              </li>
            ))}
          </ul>
          <p className="qosp-meta-line">
            <En>{ORDERS_COPY.total}</En>
            {": "}
            <bdi dir="ltr">{formatMinorCurrency(order.amountMinor, order.currency)}</bdi>
          </p>
          {order.refunds && refundLabel(order) && (
            <p className="qosp-meta-line" dir="ltr" lang="en">
              Refunded {formatMinorCurrency(order.refunds.refundedMinor, order.currency)} · Pending {formatMinorCurrency(order.refunds.pendingMinor, order.currency)} · Net {formatMinorCurrency(order.amountMinor - order.refunds.refundedMinor, order.currency)}
            </p>
          )}
          {refundTenantId ? (
              <SandboxRefund
                key={refundTenantId + ":" + order.paymentAttemptPublicId}
                onRefresh={onRefresh}
                tenantId={refundTenantId}
                order={order}
              />
            ) : null}
        </div>
      </PortalPanel>
    </section>
  );
}
