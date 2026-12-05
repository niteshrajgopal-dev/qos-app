"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import { inventoryApi, inventoryFailureText, inventoryPath, localName } from "@/app/tenants/[tenantId]/inventory/inventory-client";
import { usePortalShell } from "@/components/portal/portal-shell-context";
import {
  PortalBadge,
  PortalField,
  PortalFilterTabs,
  PortalNotice,
  PortalPanel,
  PortalSearchField,
} from "@/components/portal/workspace/PortalWorkspace";
import { useStaffLocale } from "@/components/staff/StaffLocaleProvider";
import type { StockOperationKind } from "@/db/schema";
import type {
  StockBalancesView,
  StockBalanceView,
  StockCoverageView,
  StockMovementsPage,
  StockOperationDetailView,
} from "@/lib/inventory/stock-ledger";
import type { WarehouseView } from "@/lib/inventory/warehouses";
import { branchSelectionName, isolateText } from "@/lib/staff/branch-copy";
import { ALL_BRANCHES } from "@/lib/staff/branch-selection";
import { type StaffLocale, staffCopyWith, staffCount, staffUiCopy, type StaffUiCopyKey } from "@/lib/staff/locale";

/* QOS-201 stock tab: balances, one item in one warehouse, and the searchable
   movement ledger, for the branch chosen in the top bar (All branches is a
   read view). Every figure comes from the read-only stock API, which sums
   posted movements on the server; nothing here can change stock. The as-of
   cutoff leaves out later movements, and the coverage panel says which
   sources post and where a cost is missing, so missing never reads as zero. */

type StockView = "balances" | "ledger";
type LedgerMovement = StockMovementsPage["movements"][number];

const KIND_LABEL: Record<StockOperationKind, StaffUiCopyKey> = {
  opening_stock: "stockKindOpeningStock",
  receipt: "stockKindReceipt",
  waste: "stockKindWaste",
  count_adjustment: "stockKindCountAdjustment",
  sale_consumption: "stockKindSaleConsumption",
  reversal: "stockKindReversal",
};

const FEED_LABEL: Record<StockCoverageView["feeds"][number]["kind"], StaffUiCopyKey> = {
  opening_stock: "stockFeedOpeningStock",
  receipt: "stockFeedReceipt",
  waste: "stockFeedWaste",
  count_adjustment: "stockFeedCountAdjustment",
  sale_consumption: "stockFeedSaleConsumption",
};

function formatTime(locale: StaffLocale, iso: string) {
  return new Intl.DateTimeFormat(locale === "ar" ? "ar-AE" : "en-GB", { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(iso),
  );
}

/** `datetime-local` text (device time) to an ISO instant, or null when blank or unreadable. */
function asOfInstant(local: string): string | null {
  if (!local) return null;
  const parsed = new Date(local);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function signed(quantity: string) {
  return quantity.startsWith("-") ? quantity : `+${quantity}`;
}

function query(values: Record<string, string | null | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value) params.set(key, value);
  return params.toString();
}

export function StockPanel({
  tenantId,
  warehouses,
  initialItem,
  initialWarehouse,
}: {
  tenantId: string;
  warehouses: WarehouseView[];
  initialItem: string | null;
  initialWarehouse: string | null;
}) {
  const { locale } = useStaffLocale();
  const { branch } = usePortalShell();
  const t = (key: StaffUiCopyKey) => staffUiCopy(locale, key);
  const [view, setView] = useState<StockView>(initialItem && initialWarehouse ? "ledger" : "balances");
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [asOfLocal, setAsOfLocal] = useState("");
  const [warehouse, setWarehouse] = useState(initialWarehouse ?? "");
  const [item, setItem] = useState(initialItem ?? "");
  const [kind, setKind] = useState("");

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const selection = branch.selection;
  const asOf = asOfInstant(asOfLocal);
  const permitted = useMemo(() => new Set(branch.branches.map((entry) => entry.publicId)), [branch.branches]);
  const warehouseOptions = warehouses.filter(
    (entry) => permitted.has(entry.branch.publicId) && (selection === ALL_BRANCHES || entry.branch.publicId === selection),
  );

  if (branch.status !== "ready") {
    return (
      <PortalPanel>
        <p className="qosp-meta-line" role="status">
          {t("inventoryLoading")}
        </p>
      </PortalPanel>
    );
  }
  if (!selection) {
    return <PortalNotice tone="info">{t("stockNoBranch")}</PortalNotice>;
  }

  const filters = { branch: selection, warehouse: warehouse || null, item: item || null, q: debounced || null, asOf };
  const openPosition = (balance: StockBalanceView) => {
    setItem(balance.item.publicId);
    setWarehouse(balance.warehouse.publicId);
    setSearch("");
    setView("ledger");
  };

  return (
    <div className="qosp-stack">
      <PortalNotice tone="info">{t("stockReadOnlyNote")}</PortalNotice>
      <PortalPanel>
        <div className="qosp-panel-body qosp-inventory-filters">
          <div className="qosp-field">
            <span className="qosp-field-label" aria-hidden="true">
              {t("stockSearch")}
            </span>
            <PortalSearchField
              label={t("stockSearch")}
              placeholder={t("stockSearchPlaceholder")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <PortalField label={t("stockWarehouseFilter")}>
            <select className="qos-input" value={warehouse} onChange={(event) => setWarehouse(event.target.value)}>
              <option value="">{t("stockAllWarehouses")}</option>
              {warehouseOptions.map((entry) => {
                const name = localName(locale, entry.nameEn, entry.nameAr);
                return (
                  <option key={entry.publicId} value={entry.publicId}>
                    {`${entry.code} · ${name.text}`}
                  </option>
                );
              })}
            </select>
          </PortalField>
          <PortalField label={t("stockAsOf")} help={t("stockAsOfHelp")}>
            <input
              className="qos-input"
              type="datetime-local"
              dir="ltr"
              value={asOfLocal}
              onChange={(event) => setAsOfLocal(event.target.value)}
            />
          </PortalField>
          {asOfLocal ? (
            <div className="qosp-field">
              <button type="button" className="qos-btn" data-variant="secondary" data-size="sm" onClick={() => setAsOfLocal("")}>
                {t("stockAsOfNow")}
              </button>
            </div>
          ) : null}
        </div>
        <p className="qosp-meta-line qosp-panel-body">
          {staffCopyWith(locale, "stockBranchShown", {
            branch: isolateText(branchSelectionName(locale, selection, branch.branches) ?? ""),
          })}
        </p>
      </PortalPanel>

      <PortalFilterTabs
        label={t("stockViewLabel")}
        value={view}
        onChange={(next) => setView(next === "ledger" ? "ledger" : "balances")}
        controls="stock-view"
        tabs={[
          { id: "balances", label: t("stockBalancesTitle") },
          { id: "ledger", label: t("stockLedgerTitle") },
        ]}
      />

      <div id="stock-view">
        {view === "balances" ? (
          <BalancesView tenantId={tenantId} filters={filters} onOpen={openPosition} />
        ) : (
          <LedgerView
            tenantId={tenantId}
            filters={{ ...filters, kind: kind || null }}
            kind={kind}
            onKind={setKind}
            position={item && warehouse ? { item, warehouse } : null}
            onClearPosition={() => setItem("")}
          />
        )}
      </div>
    </div>
  );
}

type Filters = { branch: string; warehouse: string | null; item: string | null; q: string | null; asOf: string | null };

function BalancesView({ tenantId, filters, onOpen }: { tenantId: string; filters: Filters; onOpen: (balance: StockBalanceView) => void }) {
  const { locale } = useStaffLocale();
  const t = (key: StaffUiCopyKey) => staffUiCopy(locale, key);
  const [state, setState] = useState<{ key: string; data: StockBalancesView | null; error: string | null } | null>(null);
  const key = query({ ...filters });

  useEffect(() => {
    let live = true;
    void inventoryApi<StockBalancesView>(`/api/tenants/${tenantId}/inventory/stock/balances?${key}`).then((result) => {
      if (!live) return;
      setState(
        result.ok
          ? { key, data: result.data, error: null }
          : { key, data: null, error: inventoryFailureText(locale, result, "inventoryLoadError") },
      );
    });
    return () => {
      live = false;
    };
  }, [tenantId, key, locale]);

  if (!state || state.key !== key) {
    return (
      <PortalPanel>
        <p className="qosp-meta-line" role="status">
          {t("inventoryLoading")}
        </p>
      </PortalPanel>
    );
  }
  if (!state.data) {
    return <PortalNotice tone="error">{state.error}</PortalNotice>;
  }
  const data = state.data;
  return (
    <div className="qosp-stack">
      <PortalPanel>
        <h2 className="qosp-panel-title">{t("stockBalancesTitle")}</h2>
        <p className="qosp-panel-help">{t("stockBalancesHelp")}</p>
        <p className="qosp-meta-line qosp-panel-body" role="status">
          {staffCopyWith(locale, "stockAsOfShowing", { time: isolateText(formatTime(locale, data.asOf)) })}
        </p>
        {data.balances.length === 0 ? (
          <div className="qosp-panel-body">
            <PortalNotice tone="info">{t("stockBalancesEmpty")}</PortalNotice>
          </div>
        ) : (
          <ul className="qosp-branch-list qosp-panel-body" aria-label={t("stockBalancesTitle")}>
            {data.balances.map((balance) => (
              <BalanceRow key={`${balance.warehouse.publicId}-${balance.item.publicId}`} tenantId={tenantId} balance={balance} onOpen={onOpen} />
            ))}
          </ul>
        )}
      </PortalPanel>
      <CoveragePanel coverage={data.coverage} />
    </div>
  );
}

function BalanceRow({ tenantId, balance, onOpen }: { tenantId: string; balance: StockBalanceView; onOpen: (balance: StockBalanceView) => void }) {
  const { locale } = useStaffLocale();
  const t = (key: StaffUiCopyKey) => staffUiCopy(locale, key);
  const itemName = localName(locale, balance.item.nameEn, balance.item.nameAr);
  const warehouseName = localName(locale, balance.warehouse.nameEn, balance.warehouse.nameAr);
  return (
    <li className="qosp-branch-row qosp-subcard">
      <div className="qosp-branch-row-main">
        <Link className="qosp-branch-row-name" href={inventoryPath(tenantId, `/items/${balance.item.publicId}`)}>
          <bdi dir={itemName.dir}>{itemName.text}</bdi>
        </Link>
        <span>
          <code className="qosp-code" dir="ltr">
            {balance.warehouse.code}
          </code>{" "}
          <bdi dir={warehouseName.dir}>{warehouseName.text}</bdi>
        </span>
        <bdi className="qosp-meta-line">{balance.branch.name}</bdi>
      </div>
      <div className="qosp-branch-row-main">
        <span className="qosp-branch-row-label">{t("stockQuantity")}</span>
        <bdi dir="ltr" className="qosp-inventory-cost-amount">
          {`${balance.quantityDisplay} ${balance.storageUnit.code}`}
        </bdi>
        <span className="qosp-meta-line">{staffCount(locale, "stockMovementsCount", balance.movementCount)}</span>
        <span className="qosp-meta-line">
          {staffCopyWith(locale, "stockLastMovement", { time: isolateText(formatTime(locale, balance.lastEffectiveAt)) })}
        </span>
      </div>
      <div className="qosp-branch-row-status">
        <span className="qosp-branch-row-label">{t("stockValue")}</span>
        <ValuationText valuation={balance.valuation} />
        {balance.item.status === "archived" || balance.warehouse.status === "archived" ? (
          <PortalBadge tone="neutral">{t("inventoryStatusArchived")}</PortalBadge>
        ) : null}
      </div>
      <div className="qosp-branch-row-status">
        <button type="button" className="qos-btn" data-variant="secondary" data-size="sm" onClick={() => onOpen(balance)}>
          {t("stockOpenPosition")}
        </button>
      </div>
    </li>
  );
}

function ValuationText({ valuation }: { valuation: StockBalanceView["valuation"] }) {
  const { locale } = useStaffLocale();
  const t = (key: StaffUiCopyKey) => staffUiCopy(locale, key);
  if (valuation.status === "known") {
    return (
      <bdi dir="ltr" className="qosp-inventory-cost-amount">
        {`${valuation.value} ${valuation.currency}`}
      </bdi>
    );
  }
  return (
    <>
      <PortalBadge tone="warm" wrap>
        {t(valuation.status === "missing_cost" ? "stockValueMissingCost" : "stockValuePolicyPending")}
      </PortalBadge>
      {valuation.status === "policy_pending" ? (
        <span className="qosp-meta-line">{staffCount(locale, "stockPolicyPendingMovements", valuation.policyPendingCount)}</span>
      ) : null}
      {valuation.missingCostCount > 0 ? (
        <span className="qosp-meta-line">{staffCount(locale, "stockMissingCostMovements", valuation.missingCostCount)}</span>
      ) : null}
      <span className="qosp-meta-line">{t("stockValueNotZero")}</span>
    </>
  );
}

function CoveragePanel({ coverage }: { coverage: StockCoverageView }) {
  const { locale } = useStaffLocale();
  const t = (key: StaffUiCopyKey) => staffUiCopy(locale, key);
  return (
    <PortalPanel>
      <h2 className="qosp-panel-title">{t("stockCoverageTitle")}</h2>
      <p className="qosp-panel-help">{t("stockCoverageNote")}</p>
      <ul className="qosp-branch-list qosp-panel-body" aria-label={t("stockCoverageTitle")}>
        {coverage.feeds.map((feed) => (
          <li key={feed.kind} className="qosp-branch-row qosp-subcard" data-columns="3">
            <strong className="qosp-branch-row-name">{t(FEED_LABEL[feed.kind])}</strong>
            <span className="qosp-branch-row-main">{staffCount(locale, "stockMovementsCount", feed.movementCount)}</span>
            <div className="qosp-branch-row-status">
              <PortalBadge tone={feed.connected ? "positive" : "warm"}>
                {t(feed.connected ? "stockFeedPosting" : "stockFeedNotPosting")}
              </PortalBadge>
            </div>
          </li>
        ))}
      </ul>
      <ul className="qosp-meta-line qosp-panel-body qosp-stack">
        {coverage.reversalCount > 0 ? <li>{staffCount(locale, "stockReversalMovements", coverage.reversalCount)}</li> : null}
        {coverage.recordedAfterCutoffCount > 0 ? (
          <li>{staffCount(locale, "stockRecordedAfterCutoff", coverage.recordedAfterCutoffCount)}</li>
        ) : null}
        <li>
          {staffCopyWith(locale, "stockWarehousesCoverage", {
            withMovements: isolateText(String(coverage.warehouses.withMovements)),
            inScope: isolateText(String(coverage.warehouses.inScope)),
          })}
        </li>
        <li>{staffCopyWith(locale, "stockComputedAt", { time: isolateText(formatTime(locale, coverage.computedAt)) })}</li>
      </ul>
    </PortalPanel>
  );
}

function LedgerView({
  tenantId,
  filters,
  kind,
  onKind,
  position,
  onClearPosition,
}: {
  tenantId: string;
  filters: Filters & { kind: string | null };
  kind: string;
  onKind: (kind: string) => void;
  position: { item: string; warehouse: string } | null;
  onClearPosition: () => void;
}) {
  const { locale } = useStaffLocale();
  const t = (key: StaffUiCopyKey) => staffUiCopy(locale, key);
  const key = query({ ...filters });
  const [state, setState] = useState<{
    key: string;
    movements: LedgerMovement[];
    nextCursor: string | null;
    asOf: string | null;
    error: string | null;
    loadingMore: boolean;
  } | null>(null);

  const fetchPage = useCallback(
    (cursor: string | null) =>
      inventoryApi<StockMovementsPage>(`/api/tenants/${tenantId}/inventory/stock/movements?${key}${cursor ? `&${query({ cursor })}` : ""}`),
    [tenantId, key],
  );

  useEffect(() => {
    let live = true;
    void fetchPage(null).then((result) => {
      if (!live) return;
      setState(
        result.ok
          ? { key, movements: result.data.movements, nextCursor: result.data.nextCursor, asOf: result.data.asOf, error: null, loadingMore: false }
          : { key, movements: [], nextCursor: null, asOf: null, error: inventoryFailureText(locale, result, "inventoryLoadError"), loadingMore: false },
      );
    });
    return () => {
      live = false;
    };
  }, [fetchPage, key, locale]);

  async function loadMore() {
    if (!state?.nextCursor) return;
    setState({ ...state, loadingMore: true });
    const result = await fetchPage(state.nextCursor);
    setState((current) =>
      current && current.key === key
        ? result.ok
          ? { ...current, movements: [...current.movements, ...result.data.movements], nextCursor: result.data.nextCursor, loadingMore: false }
          : { ...current, error: inventoryFailureText(locale, result, "inventoryLoadError"), loadingMore: false }
        : current,
    );
  }

  const ready = state && state.key === key;
  return (
    <PortalPanel>
      <h2 className="qosp-panel-title">{t(position ? "stockPositionTitle" : "stockLedgerTitle")}</h2>
      <p className="qosp-panel-help">{t("stockLedgerHelp")}</p>
      <div className="qosp-panel-body qosp-inventory-filters">
        <div className="qosp-field">
          {position ? (
            <button type="button" className="qos-btn" data-variant="secondary" data-size="sm" onClick={onClearPosition}>
              {t("stockPositionClear")}
            </button>
          ) : null}
        </div>
        <PortalField label={t("stockKindFilter")}>
          <select className="qos-input" value={kind} onChange={(event) => onKind(event.target.value)}>
            <option value="">{t("inventoryFilterAll")}</option>
            {(Object.keys(KIND_LABEL) as StockOperationKind[]).map((entry) => (
              <option key={entry} value={entry}>
                {t(KIND_LABEL[entry])}
              </option>
            ))}
          </select>
        </PortalField>
      </div>
      {!ready ? (
        <p className="qosp-meta-line qosp-panel-body" role="status">
          {t("inventoryLoading")}
        </p>
      ) : state.error && state.movements.length === 0 ? (
        <div className="qosp-panel-body">
          <PortalNotice tone="error">{state.error}</PortalNotice>
        </div>
      ) : (
        <>
          {state.asOf ? (
            <p className="qosp-meta-line qosp-panel-body" role="status">
              {staffCopyWith(locale, "stockAsOfShowing", { time: isolateText(formatTime(locale, state.asOf)) })}
            </p>
          ) : null}
          {state.movements.length === 0 ? (
            <div className="qosp-panel-body">
              <PortalNotice tone="info">{t("stockLedgerEmpty")}</PortalNotice>
            </div>
          ) : (
            <ul className="qosp-branch-list qosp-panel-body" aria-label={t("stockLedgerTitle")}>
              {state.movements.map((movement) => (
                <MovementRow key={movement.publicId} tenantId={tenantId} movement={movement} />
              ))}
            </ul>
          )}
          {state.error ? (
            <div className="qosp-panel-body">
              <PortalNotice tone="error">{state.error}</PortalNotice>
            </div>
          ) : null}
          {state.nextCursor ? (
            <div className="qosp-panel-body">
              <button
                type="button"
                className="qos-btn"
                data-variant="secondary"
                data-size="sm"
                disabled={state.loadingMore}
                onClick={() => void loadMore()}
              >
                {t("stockLoadMore")}
              </button>
            </div>
          ) : null}
        </>
      )}
    </PortalPanel>
  );
}

function MovementRow({ tenantId, movement }: { tenantId: string; movement: LedgerMovement }) {
  const { locale } = useStaffLocale();
  const t = (key: StaffUiCopyKey) => staffUiCopy(locale, key);
  const itemName = localName(locale, movement.item.nameEn, movement.item.nameAr);
  const warehouseName = localName(locale, movement.warehouse.nameEn, movement.warehouse.nameAr);
  const unit = movement.storageUnit.code;
  const converted = movement.enteredUnit.publicId !== movement.storageUnit.publicId;
  return (
    <li className="qosp-branch-row qosp-subcard">
      <div className="qosp-branch-row-main">
        <PortalBadge tone={movement.operationKind === "reversal" ? "warm" : "neutral"}>{t(KIND_LABEL[movement.operationKind])}</PortalBadge>
        <Link className="qosp-branch-row-name" href={inventoryPath(tenantId, `/items/${movement.item.publicId}`)}>
          <bdi dir={itemName.dir}>{itemName.text}</bdi>
        </Link>
        <span>
          <code className="qosp-code" dir="ltr">
            {movement.warehouse.code}
          </code>{" "}
          <bdi dir={warehouseName.dir}>{warehouseName.text}</bdi>
        </span>
        <bdi className="qosp-meta-line">{movement.branch.name}</bdi>
      </div>
      <div className="qosp-branch-row-main">
        <span className="qosp-branch-row-label">{t("stockQuantity")}</span>
        <bdi dir="ltr" className="qosp-inventory-cost-amount">{`${signed(movement.quantity)} ${unit}`}</bdi>
        {converted ? (
          <span className="qosp-meta-line">
            {staffCopyWith(locale, "stockEnteredAs", {
              quantity: isolateText(movement.enteredQuantity),
              unit: isolateText(movement.enteredUnit.code),
            })}
          </span>
        ) : null}
        <span className="qosp-meta-line">
          {staffCopyWith(locale, "stockBalanceAfter", { quantity: isolateText(movement.positionAfter), unit: isolateText(unit) })}
        </span>
        <span className="qosp-branch-row-label">{t("stockValue")}</span>
        {movement.valueStatus === "known" ? (
          <bdi dir="ltr" className="qosp-inventory-cost-amount">{`${movement.value} ${movement.currency}`}</bdi>
        ) : (
          <PortalBadge tone="warm" wrap>
            {t(movement.valueStatus === "missing_cost" ? "stockValueMissingCost" : "stockValuePolicyPending")}
          </PortalBadge>
        )}
      </div>
      <dl className="qosp-branch-row-main qosp-inventory-units">
        <div className="qosp-inventory-unit-line">
          <dt className="qosp-branch-row-label">{t("stockEffective")}</dt>
          <dd>{formatTime(locale, movement.effectiveAt)}</dd>
        </div>
        <div className="qosp-inventory-unit-line">
          <dt className="qosp-branch-row-label">{t("stockRecorded")}</dt>
          <dd>{formatTime(locale, movement.recordedAt)}</dd>
        </div>
        <div className="qosp-inventory-unit-line">
          <dt className="qosp-branch-row-label">{t("stockActor")}</dt>
          <dd>
            <bdi dir="ltr">{movement.actorSubject}</bdi>
          </dd>
        </div>
        <div className="qosp-inventory-unit-line">
          <dt className="qosp-branch-row-label">{t("stockSource")}</dt>
          <dd>
            <bdi dir="ltr">{movement.source.reference ?? movement.source.publicId}</bdi>
          </dd>
        </div>
        {movement.reversesMovementPublicId ? <dd className="qosp-meta-line">{t("stockReversesMovement")}</dd> : null}
      </dl>
      <div className="qosp-branch-row-status">
        <OperationDetail tenantId={tenantId} operationPublicId={movement.operationPublicId} />
      </div>
    </li>
  );
}

function OperationDetail({ tenantId, operationPublicId }: { tenantId: string; operationPublicId: string }) {
  const { locale } = useStaffLocale();
  const t = (key: StaffUiCopyKey) => staffUiCopy(locale, key);
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<StockOperationDetailView | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (!next || detail) return;
    const result = await inventoryApi<StockOperationDetailView>(
      `/api/tenants/${tenantId}/inventory/stock/operations/${encodeURIComponent(operationPublicId)}`,
    );
    if (result.ok) {
      setDetail(result.data);
      setError(null);
    } else {
      setError(inventoryFailureText(locale, result, "inventoryLoadError"));
    }
  }

  return (
    <>
      <button type="button" className="qos-btn" data-variant="secondary" data-size="sm" aria-expanded={open} onClick={() => void toggle()}>
        {t(open ? "stockHideOperation" : "stockShowOperation")}
      </button>
      {open ? (
        error ? (
          <PortalNotice tone="error">{error}</PortalNotice>
        ) : !detail ? (
          <span className="qosp-meta-line" role="status">
            {t("inventoryLoading")}
          </span>
        ) : (
          <dl className="qosp-inventory-units">
            <div className="qosp-inventory-unit-line">
              <dt className="qosp-branch-row-label">{t(KIND_LABEL[detail.kind])}</dt>
              <dd>
                <code className="qosp-code" dir="ltr">
                  {detail.publicId}
                </code>
              </dd>
            </div>
            <div className="qosp-inventory-unit-line">
              <dt className="qosp-branch-row-label">{t("stockSource")}</dt>
              <dd>
                <bdi dir="ltr">{[detail.source.type, detail.source.publicId, detail.source.reference].filter(Boolean).join(" · ")}</bdi>
              </dd>
            </div>
            <dd className="qosp-meta-line">{staffCount(locale, "stockMovementsCount", detail.movements.length)}</dd>
            {detail.reason ? (
              <div className="qosp-inventory-unit-line">
                <dt className="qosp-branch-row-label">{t("stockOperationReason")}</dt>
                <dd>
                  <bdi>{detail.reason}</bdi>
                </dd>
              </div>
            ) : null}
            {detail.reversesOperationPublicId ? (
              <div className="qosp-inventory-unit-line">
                <dt className="qosp-branch-row-label">{t("stockOperationReverses")}</dt>
                <dd>
                  <code className="qosp-code" dir="ltr">
                    {detail.reversesOperationPublicId}
                  </code>
                </dd>
              </div>
            ) : null}
            {detail.reversedByOperationPublicId ? (
              <div className="qosp-inventory-unit-line">
                <dt className="qosp-branch-row-label">{t("stockOperationReversedBy")}</dt>
                <dd>
                  <code className="qosp-code" dir="ltr">
                    {detail.reversedByOperationPublicId}
                  </code>
                </dd>
              </div>
            ) : null}
          </dl>
        )
      ) : null}
    </>
  );
}
