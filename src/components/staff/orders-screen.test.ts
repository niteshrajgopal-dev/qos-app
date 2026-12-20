import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { PortalShellState } from "@/components/portal/portal-shell-context";
import { ORDERS_COPY } from "@/lib/staff/orders-copy";
import type { StaffOrder, StaffOrdersSummary } from "@/lib/staff/orders-view";
import type { StaffLocale } from "@/lib/staff/locale";

import { OrderDetails, OrdersScreenView } from "./orders-screen";

type OrdersScreenHelpers = typeof import("./orders-screen") & {
  filterStaffOrders: (orders: StaffOrder[], query: string, filter: string) => StaffOrder[];
  ordersEmptyCopy: (loadedCount: number, visibleCount: number, allBranches: boolean) => string;
};

const localeState = vi.hoisted(() => ({ locale: "en" as StaffLocale }));
const branchState = vi.hoisted(() => ({
  status: "ready" as const,
  selection: "loc_quotes_hbz" as string,
  branches: [
    {
      publicId: "loc_quotes_hbz",
      name: "HBZ Stadium",
      status: "active" as const,
      timezone: "Asia/Dubai",
      currency: "AED",
    },
  ],
  allBranchesAllowed: true,
  baseCurrency: "AED",
  role: "administrator" as const,
  requestedBusinessLabels: [] as PortalShellState["branch"]["requestedBusinessLabels"],
}));

vi.mock("@/components/staff/StaffLocaleProvider", () => ({
  useStaffLocale: () => ({ locale: localeState.locale, setLocale: () => undefined }),
}));

vi.mock("@/components/portal/portal-shell-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/portal/portal-shell-context")>();
  return {
    ...actual,
    usePortalShell: () => ({
      tenantId: "tenant-quotes",
      tenantPublicId: "ten_quotes_dev",
      tenantName: "Quotes",
      personName: "Jamie",
      roleLabel: "Administrator",
      motion: false,
      toggleMotion: () => undefined,
      branch: branchState,
      requestBranchChange: () => undefined,
      registerUnsavedWork: () => () => undefined,
    }),
  };
});

const branch = branchState;

function paidOrder(): StaffOrder {
  return {
    paymentAttemptPublicId: "pay_authoritative_1",
    quotePublicId: "qte_authoritative_1",
    basketPublicId: "bsk_authoritative_1",
    basketVersion: 3,
    customerName: "Pilot customer",
    customerEmail: "pilot@example.com",
    locationPublicId: "loc_quotes_hbz",
    locationName: "HBZ Stadium",
    storefrontPublicId: "stf_quotes_e748d7fc",
    storefrontName: "Quotes storefront",
    channel: "online_store",
    fulfilment: "collection",
    paymentStatus: "succeeded",
    processingOwner: "payments_service",
    provider: "stripe",
    providerMode: "sandbox",
    amountMinor: 3600,
    currency: "AED",
    createdAt: "2026-12-20T12:00:00.000Z",
    paidAt: "2026-12-20T12:01:00.000Z",
    needsReconciliation: false,
    exception: null,
    duplicateOfPaymentAttemptPublicId: null,
    lines: [{ quantity: 2, displayNameEn: "Flat white", lineTotalMinor: 3600 }],
  };
}

function summaryOf(orders: StaffOrder[]): StaffOrdersSummary {
  const paid = orders.filter((order) => order.paymentStatus === "succeeded" && order.exception === null);
  const revenue = new Map<string, number>();
  for (const order of paid) revenue.set(order.currency, (revenue.get(order.currency) ?? 0) + order.amountMinor);
  return {
    attempts: orders.length,
    paidOrders: paid.length,
    exceptions: orders.filter((order) => order.exception !== null).length,
    revenue: [...revenue.entries()].map(([currency, amountMinor]) => ({ currency, amountMinor })),
  };
}

function render(
  locale: StaffLocale,
  orders: StaffOrder[] | null,
  error: string | null = null,
  summary: StaffOrdersSummary | null = orders ? summaryOf(orders) : null,
) {
  localeState.locale = locale;
  return renderToStaticMarkup(
    createElement(OrdersScreenView, {
      branch,
      orders,
      summary,
      error,
    }),
  );
}

describe("QOS Admin Orders screen (QOS-256)", () => {
  it("renders the authoritative payment attempt instead of the prototype sample rows", () => {
    const html = render("en", [paidOrder()]);
    expect(html).toContain("pay_authoritative_1");
    expect(html).toContain("Pilot customer");
    expect(html).toContain("36.00 AED");
    expect(html).not.toContain("QO-10428");
    expect(html).not.toContain("A. Rahman");
    expect(html).not.toContain("Marina Walk");
    expect(html).not.toContain("SAMPLE");
  });

  it("wraps new English-only copy left-to-right when the staff locale is Arabic", () => {
    const html = render("ar", [paidOrder()]);
    expect(html).toContain('dir="ltr" lang="en"');
    expect(html).toContain(ORDERS_COPY.subtitle);
    expect(html).toContain(ORDERS_COPY.paid);
    expect(html).toContain(ORDERS_COPY.collection);
    expect(html).not.toMatch(/text-transform:\s*uppercase/i);
    expect(html).not.toContain("ORDERS");
    expect(html).not.toContain("EVERY ORDER");
  });

  it("keeps sentence-case English fallbacks for empty and error states", () => {
    expect(render("ar", [])).toContain(ORDERS_COPY.empty);
    expect(render("en", null, "denied")).toContain(ORDERS_COPY.loadError);
    expect(ORDERS_COPY.allAttempts).toBe("All checkout attempts");
    expect(ORDERS_COPY.exceptions).toBe("Exceptions");
    expect(ORDERS_COPY.allAttempts).not.toBe(ORDERS_COPY.allAttempts.toUpperCase());
    expect(ORDERS_COPY.paid).not.toBe(ORDERS_COPY.paid.toUpperCase());
  });

  it("shows revenue per currency when all branches span more than one currency", () => {
    branchState.selection = "all";
    try {
      const aed = paidOrder();
      const sar = {
        ...paidOrder(),
        paymentAttemptPublicId: "pay_authoritative_sar",
        basketPublicId: "bsk_authoritative_sar",
        locationPublicId: "loc_quotes_hct",
        locationName: "HCT",
        amountMinor: 2000,
        currency: "SAR",
      };
      const html = render("en", [aed, sar]);
      expect(html).toContain("36.00 AED");
      expect(html).toContain("20.00 SAR");
      expect(html).not.toContain("56.00");
      expect(html).toContain(ORDERS_COPY.revenueSubMulti);
    } finally {
      branchState.selection = "loc_quotes_hbz";
    }
  });

  it("labels the attempts tab separately from the paid orders count", () => {
    const pending = { ...paidOrder(), paymentAttemptPublicId: "pay_pending", paymentStatus: "pending" as const, paidAt: null };
    const expired = { ...paidOrder(), paymentAttemptPublicId: "pay_expired", paymentStatus: "expired" as const, paidAt: null };
    const html = render("en", [paidOrder(), pending, expired]);
    expect(html).toContain(ORDERS_COPY.allAttempts);
    expect(html).not.toContain(">All orders<");
    expect(html).toMatch(new RegExp(`${ORDERS_COPY.allAttempts}</span><span class="qosp-filter-count">3<`));
    expect(html).toMatch(new RegExp(`${ORDERS_COPY.paid}</span><span class="qosp-filter-count">1<`));
    expect(html).toContain(ORDERS_COPY.ordersSub);
  });

  it("does not describe all branches as the selected branch", () => {
    branchState.selection = "all";
    try {
      const html = render("en", [paidOrder()]);
      expect(html).not.toContain("selected branch");
      expect(html).toContain(ORDERS_COPY.subtitleAll);
      expect(html).toContain(ORDERS_COPY.ordersSubAll);
      expect(render("ar", [])).toContain(ORDERS_COPY.emptyAll);
    } finally {
      branchState.selection = "loc_quotes_hbz";
    }
  });

  it("opens order details from a keyboard-focusable button in the order cell", () => {
    const html = render("en", [paidOrder()]);
    expect(html).toMatch(
      /<td><button type="button" class="[^"]*" aria-expanded="false" aria-controls="qos-order-details"><bdi dir="ltr">pay_authoritative_1<\/bdi><\/button><\/td>/,
    );
    expect(html).not.toContain("cursor:pointer");
  });

  it("renders the details panel as a focus target for narrow screens", () => {
    localeState.locale = "en";
    const html = renderToStaticMarkup(createElement(OrderDetails, { order: paidOrder(), onClose: () => undefined }));
    expect(html).toContain('id="qos-order-details"');
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain('aria-labelledby="qos-order-details-title"');
  });

  it("labels legacy fixture attempts as test fixtures, not Stripe payments", () => {
    const fixture = { ...paidOrder(), processingOwner: "legacy_qos" as const, providerMode: "fixture" as const };
    const html = render("en", [fixture]);
    expect(html).toContain(ORDERS_COPY.legacyFixture);
    expect(html).not.toContain(ORDERS_COPY.legacyStripe);
  });

  it("uses the approved Arabic orders title in the Arabic locale", () => {
    const html = render("ar", [paidOrder()]);
    expect(html).toContain('<h1 class="qosp-content-title">الطلبات</h1>');
    expect(render("en", [paidOrder()])).toContain('<h1 class="qosp-content-title">Orders</h1>');
  });

  it("closes the details panel on Escape and returns focus to the triggering order ID button", () => {
    const source = readFileSync(path.join(__dirname, "orders-screen.tsx"), "utf8");
    expect(source).toContain("isOverlayDismissKey");
    expect(source).toMatch(/addEventListener\(\s*["']keydown["']/);
    expect(source).toMatch(/removeEventListener\(\s*["']keydown["']/);
    expect(source).toMatch(/orderButtons\.current\.get\(selectedId\)\?\.focus\(\)/);
    expect(source).toContain("setSelectedId(null)");
  });

  it("shows No matching orders when search hides loaded rows", async () => {
    const screen = (await import("./orders-screen")) as OrdersScreenHelpers;
    expect(screen.filterStaffOrders).toEqual(expect.any(Function));
    expect(screen.ordersEmptyCopy).toEqual(expect.any(Function));
    const orders = [paidOrder()];
    const visible = screen.filterStaffOrders(orders, "no-such-customer", "all");
    expect(visible).toHaveLength(0);
    expect(screen.ordersEmptyCopy(orders.length, visible.length, false)).toBe("No matching orders");
    expect(screen.ordersEmptyCopy(orders.length, visible.length, true)).toBe("No matching orders");
    expect(readFileSync(path.join(__dirname, "../../lib/staff/orders-copy.ts"), "utf8")).toContain(
      'noMatching: "No matching orders"',
    );
    expect(readFileSync(path.join(__dirname, "orders-screen.tsx"), "utf8")).toContain("ordersEmptyCopy");
  });

  it("shows No matching orders when a tab filter hides loaded rows", async () => {
    const screen = (await import("./orders-screen")) as OrdersScreenHelpers;
    const paid = paidOrder();
    const visible = screen.filterStaffOrders([paid], "", "exceptions");
    expect(visible).toHaveLength(0);
    expect(screen.ordersEmptyCopy([paid].length, visible.length, false)).toBe("No matching orders");
    expect(screen.filterStaffOrders([paid], "", "all")).toEqual([paid]);
  });

  it("keeps the first-run empty state when the store has no orders", async () => {
    const screen = (await import("./orders-screen")) as OrdersScreenHelpers;
    expect(screen.ordersEmptyCopy(0, 0, false)).toBe(ORDERS_COPY.empty);
    expect(screen.ordersEmptyCopy(0, 0, true)).toBe(ORDERS_COPY.emptyAll);
    const html = render("en", []);
    expect(html).toContain(ORDERS_COPY.empty);
    expect(html).toContain(ORDERS_COPY.emptyHint);
    expect(html).not.toContain("No matching orders");
    expect(render("ar", [])).toContain('dir="ltr" lang="en"');
  });

  it("brings the details panel into view when opening a top row", () => {
    const source = readFileSync(path.join(__dirname, "orders-screen.tsx"), "utf8");
    expect(source).toMatch(
      /scrollIntoView\(\s*\{\s*behavior:\s*["']smooth["']\s*,\s*block:\s*["']nearest["']\s*\}\s*\)/,
    );
  });
});
