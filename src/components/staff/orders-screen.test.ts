import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { PortalShellState } from "@/components/portal/portal-shell-context";
import { ORDERS_COPY } from "@/lib/staff/orders-copy";
import type { StaffOrder } from "@/lib/staff/orders-view";
import type { StaffLocale } from "@/lib/staff/locale";

import { OrdersScreenView } from "./orders-screen";

const localeState = vi.hoisted(() => ({ locale: "en" as StaffLocale }));
const branchState = vi.hoisted(() => ({
  status: "ready" as const,
  selection: "loc_quotes_hbz",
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
    amountMinor: 3600,
    currency: "AED",
    createdAt: "2026-12-20T12:00:00.000Z",
    paidAt: "2026-12-20T12:01:00.000Z",
    needsReconciliation: false,
    exception: null,
    lines: [{ quantity: 2, displayNameEn: "Flat white", lineTotalMinor: 3600 }],
  };
}

function render(locale: StaffLocale, orders: StaffOrder[] | null, error: string | null = null) {
  localeState.locale = locale;
  return renderToStaticMarkup(
    createElement(OrdersScreenView, {
      branch,
      orders,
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
    expect(ORDERS_COPY.allOrders).toBe("All orders");
    expect(ORDERS_COPY.exceptions).toBe("Exceptions");
    expect(ORDERS_COPY.allOrders).not.toBe(ORDERS_COPY.allOrders.toUpperCase());
    expect(ORDERS_COPY.paid).not.toBe(ORDERS_COPY.paid.toUpperCase());
  });
});
