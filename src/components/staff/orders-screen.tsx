"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";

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
import { ORDERS_COPY } from "@/lib/staff/orders-copy";
import {
  isExceptionOrder,
  isPaidOrder,
  type StaffOrder,
  type StaffOrderException,
} from "@/lib/staff/orders-view";
import { formatMinorCurrency } from "@/lib/staff/workspace-view";
import { staffUiCopy } from "@/lib/staff/locale";

function En({ children }: { children: ReactNode }) {
  return (
    <span dir="ltr" lang="en">
      {children}
    </span>
  );
}

function exceptionLabel(exception: StaffOrderException) {
  if (exception === "needs_reconciliation") return ORDERS_COPY.needsReconciliation;
  if (exception === "payment_failed") return ORDERS_COPY.paymentFailed;
  return ORDERS_COPY.paymentUnknown;
}

function statusLabel(order: StaffOrder) {
  if (order.exception) return exceptionLabel(order.exception);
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
  if (order.exception) return "danger";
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

export function OrdersScreen() {
  const { tenantId, branch } = usePortalShell();
  const requestKey =
    branch.status === "ready" && branch.selection ? `${tenantId}:${branch.selection}` : null;
  const [loaded, setLoaded] = useState<{
    key: string;
    orders: StaffOrder[] | null;
    error: string | null;
  }>({ key: "", orders: null, error: null });

  useEffect(() => {
    if (!requestKey || !branch.selection) {
      return;
    }
    const controller = new AbortController();
    const selection = branch.selection;
    staffApiFetch(
      `/api/tenants/${encodeURIComponent(tenantId)}/staff/orders?branch=${encodeURIComponent(selection)}`,
      { signal: controller.signal },
    )
      .then(async (response) => {
        const body = (await response.json()) as { orders?: StaffOrder[]; error?: string };
        if (controller.signal.aborted) return;
        if (!response.ok) {
          setLoaded({ key: requestKey, orders: null, error: body.error ?? "denied" });
          return;
        }
        setLoaded({ key: requestKey, orders: body.orders ?? [], error: null });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setLoaded({ key: requestKey, orders: null, error: "denied" });
        }
      });
    return () => controller.abort();
  }, [requestKey, tenantId, branch.selection]);

  const orders = loaded.key === requestKey ? loaded.orders : null;
  const error = loaded.key === requestKey ? loaded.error : null;
  return <OrdersScreenView branch={branch} orders={orders} error={error} />;
}

export function OrdersScreenView({
  branch,
  orders,
  error,
}: {
  branch: PortalBranchState;
  orders: StaffOrder[] | null;
  error: string | null;
}) {
  const { locale } = useStaffLocale();
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const visible = useMemo(() => {
    const rows = orders ?? [];
    return rows.filter((order) => {
      if (!matchesQuery(order, query)) return false;
      if (filter === "paid") return isPaidOrder(order);
      if (filter === "exceptions") return isExceptionOrder(order);
      return true;
    });
  }, [filter, orders, query]);

  const selected = visible.find((order) => order.paymentAttemptPublicId === selectedId) ?? null;
  const paid = (orders ?? []).filter(isPaidOrder);
  const exceptions = (orders ?? []).filter(isExceptionOrder);
  const revenue = paid.reduce((sum, order) => sum + order.amountMinor, 0);
  const currency = paid[0]?.currency ?? branch.baseCurrency ?? "AED";

  return (
    <PortalArea>
      <PortalPageHeader
        title={staffUiCopy(locale, "orders")}
        description={<En>{ORDERS_COPY.subtitle}</En>}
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
        ) : orders === null ? (
          <PortalNotice>
            <En>{ORDERS_COPY.loading}</En>
          </PortalNotice>
        ) : (
          <>
            <div className="qosp-stats-grid">
              <div className="qosp-stat qosp-glass">
                <span className="qosp-stat-label"><En>{ORDERS_COPY.revenue}</En></span>
                <strong className="qosp-stat-value"><bdi dir="ltr">{formatMinorCurrency(revenue, currency)}</bdi></strong>
                <small className="qosp-stat-sub"><En>{ORDERS_COPY.revenueSub}</En></small>
              </div>
              <div className="qosp-stat qosp-glass">
                <span className="qosp-stat-label">{staffUiCopy(locale, "orders")}</span>
                <strong className="qosp-stat-value"><bdi dir="ltr">{String(paid.length)}</bdi></strong>
                <small className="qosp-stat-sub"><En>{ORDERS_COPY.ordersSub}</En></small>
              </div>
              <div className="qosp-stat qosp-glass">
                <span className="qosp-stat-label"><En>{ORDERS_COPY.exceptions}</En></span>
                <strong className="qosp-stat-value"><bdi dir="ltr">{String(exceptions.length)}</bdi></strong>
                <small className="qosp-stat-sub"><En>{ORDERS_COPY.exceptionsSub}</En></small>
              </div>
            </div>
            <PortalPanel>
              <div className="qosp-panel-body qosp-inventory-filters">
                <div className="qosp-filter-tabs" role="group" lang="en" dir="ltr" aria-label={ORDERS_COPY.allOrders}>
                  {(
                    [
                      { id: "all", label: ORDERS_COPY.allOrders, count: orders.length },
                      { id: "paid", label: ORDERS_COPY.paid, count: paid.length },
                      { id: "exceptions", label: ORDERS_COPY.exceptions, count: exceptions.length },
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
              {visible.length === 0 ? (
                <div className="qosp-panel-body">
                  <PortalNotice tone="info">
                    <En>{ORDERS_COPY.empty}</En>
                  </PortalNotice>
                  <p className="qosp-meta-line">
                    <En>{ORDERS_COPY.emptyHint}</En>
                  </p>
                </div>
              ) : (
                <div className="qos-table-wrap qosp-panel-body">
                  <table className="qos-table" data-density="dense">
                    <caption className="sr-only">
                      <En>{ORDERS_COPY.allOrders}</En>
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
                          style={{ cursor: "pointer" }}
                          onClick={() =>
                            setSelectedId(
                              selected?.paymentAttemptPublicId === order.paymentAttemptPublicId
                                ? null
                                : order.paymentAttemptPublicId,
                            )
                          }
                        >
                          <td>
                            <bdi dir="ltr">{order.paymentAttemptPublicId}</bdi>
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
                          </td>
                          <td>
                            <En>
                              {order.processingOwner === "payments_service"
                                ? ORDERS_COPY.paymentsService
                                : ORDERS_COPY.legacyStripe}
                            </En>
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
            </PortalPanel>
            {selected ? <OrderDetails order={selected} onClose={() => setSelectedId(null)} /> : null}
          </>
        )}
      </div>
    </PortalArea>
  );
}

function OrderDetails({ order, onClose }: { order: StaffOrder; onClose: () => void }) {
  return (
    <PortalPanel>
      <div className="qosp-panel-body qosp-stack">
        <div className="qosp-toolbar">
          <h2 className="qosp-panel-title">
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
          <En>
            {order.processingOwner === "payments_service" ? ORDERS_COPY.paymentsService : ORDERS_COPY.legacyStripe}
          </En>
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
      </div>
    </PortalPanel>
  );
}
