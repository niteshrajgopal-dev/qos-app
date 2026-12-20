import { and, desc, eq, inArray } from "drizzle-orm";

import type { DbClient } from "@/db/client";
import {
  customerAuthUsers,
  locations,
  storefrontCheckoutPaymentAttempts,
  storefrontCheckoutQuotes,
  storefrontCustomerBaskets,
  storefronts,
} from "@/db/schema";
import type { CheckoutPaymentOutcomeStatus } from "@/lib/checkout/checkout-payment-outcome-contract";
import type { CheckoutQuoteLineResponse, CheckoutQuoteResponse } from "@/lib/checkout/checkout-quote-contract";
import type { ActiveStaffMembership } from "@/lib/staff/auth";
import {
  ALL_BRANCHES,
  assertReadableBranch,
  loadBranchContext,
  type BranchSelection,
} from "@/lib/staff/branch-context";
import {
  fulfilmentFromQuote,
  orderException,
  type StaffOrder,
  type StaffOrderLine,
} from "@/lib/staff/orders-view";
import { withTenantContext } from "@/lib/tenant/context";

export {
  fulfilmentFromQuote,
  isExceptionOrder,
  isPaidOrder,
  orderException,
  paidObligationKey,
  type StaffOrder,
  type StaffOrderException,
  type StaffOrderLine,
} from "@/lib/staff/orders-view";

function quoteSnapshot(value: unknown): Pick<CheckoutQuoteResponse, "fees" | "lines"> {
  if (!value || typeof value !== "object") {
    return { fees: [], lines: [] };
  }
  const snapshot = value as Partial<CheckoutQuoteResponse>;
  return {
    fees: Array.isArray(snapshot.fees) ? snapshot.fees : [],
    lines: Array.isArray(snapshot.lines) ? snapshot.lines : [],
  };
}

function orderLines(lines: CheckoutQuoteLineResponse[]): StaffOrderLine[] {
  return lines.map((line) => ({
    quantity: line.quantity,
    displayNameEn: line.displayNameEn,
    lineTotalMinor: line.lineTotalMinor,
  }));
}

function toIso(value: Date | string | null | undefined) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * Staff-visible checkout orders for one authorised branch, or every branch
 * the membership may read. The payment attempt is the fulfilment record:
 * duplicate provider events update that row and never mint a second order.
 */
export async function listAuthoritativeOrders(
  db: DbClient,
  tenantId: string,
  membership: ActiveStaffMembership,
  requestedBranch: string | null | undefined,
): Promise<{ branch: BranchSelection | null; orders: StaffOrder[] }> {
  const context = await loadBranchContext(db, tenantId, membership);
  const wanted = requestedBranch?.trim() || context.defaultSelection;
  if (!wanted) {
    return { branch: null, orders: [] };
  }

  const selection = assertReadableBranch(wanted, context);
  const locationPublicIds =
    selection === ALL_BRANCHES ? context.branches.map((branch) => branch.publicId) : [selection];
  if (locationPublicIds.length === 0) {
    return { branch: selection, orders: [] };
  }

  const rows = await withTenantContext(db, tenantId, async (tx) =>
    tx
      .select({
        paymentAttemptPublicId: storefrontCheckoutPaymentAttempts.publicId,
        quotePublicId: storefrontCheckoutQuotes.publicId,
        basketPublicId: storefrontCustomerBaskets.publicId,
        basketVersion: storefrontCheckoutQuotes.basketVersion,
        customerName: customerAuthUsers.name,
        customerEmail: customerAuthUsers.email,
        locationPublicId: locations.publicId,
        locationName: locations.name,
        storefrontPublicId: storefronts.publicId,
        storefrontName: storefronts.internalName,
        paymentStatus: storefrontCheckoutPaymentAttempts.status,
        processingOwner: storefrontCheckoutPaymentAttempts.processingOwner,
        amountMinor: storefrontCheckoutPaymentAttempts.amountMinor,
        currency: storefrontCheckoutPaymentAttempts.currency,
        createdAt: storefrontCheckoutPaymentAttempts.createdAt,
        paidAt: storefrontCheckoutPaymentAttempts.reconciledAt,
        needsReconciliation: storefrontCheckoutPaymentAttempts.needsReconciliation,
        quoteSnapshot: storefrontCheckoutPaymentAttempts.quoteSnapshot,
      })
      .from(storefrontCheckoutPaymentAttempts)
      .innerJoin(
        customerAuthUsers,
        eq(customerAuthUsers.id, storefrontCheckoutPaymentAttempts.customerUserId),
      )
      .innerJoin(
        storefrontCheckoutQuotes,
        and(
          eq(storefrontCheckoutQuotes.tenantId, storefrontCheckoutPaymentAttempts.tenantId),
          eq(storefrontCheckoutQuotes.id, storefrontCheckoutPaymentAttempts.quoteId),
        ),
      )
      .innerJoin(
        storefrontCustomerBaskets,
        and(
          eq(storefrontCustomerBaskets.tenantId, storefrontCheckoutPaymentAttempts.tenantId),
          eq(storefrontCustomerBaskets.id, storefrontCheckoutPaymentAttempts.basketId),
        ),
      )
      .innerJoin(
        locations,
        and(
          eq(locations.tenantId, storefrontCustomerBaskets.tenantId),
          eq(locations.id, storefrontCustomerBaskets.locationId),
        ),
      )
      .innerJoin(
        storefronts,
        and(
          eq(storefronts.tenantId, storefrontCustomerBaskets.tenantId),
          eq(storefronts.id, storefrontCustomerBaskets.storefrontId),
        ),
      )
      .where(
        and(
          eq(storefrontCheckoutPaymentAttempts.tenantId, tenantId),
          inArray(locations.publicId, locationPublicIds),
        ),
      )
      .orderBy(desc(storefrontCheckoutPaymentAttempts.createdAt), desc(storefrontCheckoutPaymentAttempts.id)),
  );

  return {
    branch: selection,
    orders: rows.map((row) => {
      const snapshot = quoteSnapshot(row.quoteSnapshot);
      const paymentStatus = row.paymentStatus as CheckoutPaymentOutcomeStatus;
      const exception = orderException({
        status: paymentStatus,
        needsReconciliation: row.needsReconciliation,
      });
      return {
        paymentAttemptPublicId: row.paymentAttemptPublicId,
        quotePublicId: row.quotePublicId,
        basketPublicId: row.basketPublicId,
        basketVersion: row.basketVersion,
        customerName: row.customerName ?? "",
        customerEmail: row.customerEmail,
        locationPublicId: row.locationPublicId,
        locationName: row.locationName,
        storefrontPublicId: row.storefrontPublicId,
        storefrontName: row.storefrontName,
        channel: "online_store" as const,
        fulfilment: fulfilmentFromQuote(snapshot),
        paymentStatus,
        processingOwner: row.processingOwner,
        amountMinor: row.amountMinor,
        currency: row.currency,
        createdAt: toIso(row.createdAt) ?? "",
        paidAt: paymentStatus === "succeeded" ? toIso(row.paidAt) : null,
        needsReconciliation: row.needsReconciliation,
        exception,
        lines: orderLines(snapshot.lines),
      };
    }),
  };
}
