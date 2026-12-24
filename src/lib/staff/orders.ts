import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";

import type { DbClient } from "@/db/client";
import {
  customerAuthUsers,
  locations,
  storefrontCheckoutPaymentAttempts as attempts,
  storefrontCheckoutPaymentRefunds as refunds,
  storefrontCheckoutQuotes as quotes,
  storefrontCustomerBaskets as baskets,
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
  resolveOrdersPageSize,
  type StaffOrder,
  type StaffOrderLine,
  type StaffOrdersSummary,
} from "@/lib/staff/orders-view";
import { withTenantContext } from "@/lib/tenant/context";

export {
  fulfilmentFromQuote,
  isExceptionOrder,
  isPaidOrder,
  ORDERS_PAGE_SIZE_DEFAULT,
  ORDERS_PAGE_SIZE_MAX,
  orderException,
  paidObligationKey,
  resolveOrdersPageSize,
  type StaffOrder,
  type StaffOrderException,
  type StaffOrderLine,
  type StaffOrdersSummary,
} from "@/lib/staff/orders-view";

export class StaffOrdersCursorError extends Error {
  readonly statusCode = 400;

  constructor() {
    super("Invalid orders cursor.");
    this.name = "StaffOrdersCursorError";
  }
}

const CURSOR_PUBLIC_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function encodeOrdersCursor(paymentAttemptPublicId: string) {
  return Buffer.from(paymentAttemptPublicId, "utf8").toString("base64url");
}

export function decodeOrdersCursor(cursor: string) {
  const publicId = Buffer.from(cursor, "base64url").toString("utf8");
  if (!CURSOR_PUBLIC_ID.test(publicId) || encodeOrdersCursor(publicId) !== cursor) {
    throw new StaffOrdersCursorError();
  }
  return publicId;
}

const EMPTY_SUMMARY: StaffOrdersSummary = { attempts: 0, paidOrders: 0, exceptions: 0, revenue: [] };

export type StaffOrdersPage = {
  branch: BranchSelection | null;
  orders: StaffOrder[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
  /** Whole-scope totals, computed for the first page only. */
  summary: StaffOrdersSummary | null;
};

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
 * the membership may read, newest first and paged. The payment attempt is the
 * fulfilment record: duplicate provider events update that row and never mint
 * a second order. If two attempts ever succeed for one basket version, every
 * one of them is flagged `duplicate_payment` and only the first counts as paid.
 */
export async function listAuthoritativeOrders(
  db: DbClient,
  tenantId: string,
  membership: ActiveStaffMembership,
  requestedBranch: string | null | undefined,
  page: { limit?: string | number | null; cursor?: string | null } = {},
): Promise<StaffOrdersPage> {
  const limit = resolveOrdersPageSize(page.limit);
  const cursor = page.cursor?.trim() ? decodeOrdersCursor(page.cursor.trim()) : null;
  const context = await loadBranchContext(db, tenantId, membership);
  const wanted = requestedBranch?.trim() || context.defaultSelection;
  if (!wanted) {
    return { branch: null, orders: [], nextCursor: null, summary: cursor ? null : EMPTY_SUMMARY };
  }

  const selection = assertReadableBranch(wanted, context);
  const locationPublicIds =
    selection === ALL_BRANCHES ? context.branches.map((branch) => branch.publicId) : [selection];
  if (locationPublicIds.length === 0) {
    return { branch: selection, orders: [], nextCursor: null, summary: cursor ? null : EMPTY_SUMMARY };
  }

  return withTenantContext(db, tenantId, async (tx) => {
    // Every attempt in scope with its basket-version (obligation) facts. The
    // window runs before paging so a duplicate on another page is still seen.
    const obligation = sql`partition by ${attempts.basketId}, ${quotes.basketVersion}`;
    // Collapse split refunds before the obligation window so each attempt stays one row.
    const amounts = tx.select({
      attemptId: refunds.paymentAttemptId,
      settled: sql<number>`sum(${refunds.amountMinor}) filter (where ${refunds.status} = 'succeeded')`.as("settled_minor"),
      reserved: sql<number>`sum(${refunds.amountMinor}) filter (where ${refunds.status} in ('pending','submitted','unknown'))`.as("reserved_minor"),
      failed: sql<number>`count(*) filter (where ${refunds.status} = 'failed')`.as("failed_refunds"),
    }).from(refunds).where(eq(refunds.tenantId, tenantId)).groupBy(refunds.paymentAttemptId).as("refund_totals");
    const scoped = tx
      .select({
        id: attempts.id,
        refunded: sql<number>`coalesce(${amounts.settled}, 0)`.mapWith(Number).as("refunded_minor"),
        pending: sql<number>`coalesce(${amounts.reserved}, 0)`.mapWith(Number).as("pending_minor"),
        failed: sql<number>`coalesce(${amounts.failed}, 0)`.mapWith(Number).as("failed_count"),
        publicId: attempts.publicId,
        createdAt: attempts.createdAt,
        status: attempts.status,
        needsReconciliation: attempts.needsReconciliation,
        amountMinor: attempts.amountMinor,
        currency: attempts.currency,
        succeededInVersion: sql<number>`count(*) filter (where ${attempts.status} = 'succeeded') over (${obligation})`
          .mapWith(Number)
          .as("succeeded_in_version"),
        firstSucceededPublicId: sql<string>`first_value(${attempts.publicId}) over (${obligation} order by (${attempts.status} = 'succeeded') desc, ${attempts.createdAt}, ${attempts.publicId})`.as(
          "first_succeeded_public_id",
        ),
      })
      .from(attempts)
      .leftJoin(amounts, eq(amounts.attemptId, attempts.id))
      .innerJoin(quotes, and(eq(quotes.tenantId, attempts.tenantId), eq(quotes.id, attempts.quoteId)))
      .innerJoin(baskets, and(eq(baskets.tenantId, attempts.tenantId), eq(baskets.id, attempts.basketId)))
      .innerJoin(
        locations,
        and(eq(locations.tenantId, baskets.tenantId), eq(locations.id, baskets.locationId)),
      )
      .where(and(eq(attempts.tenantId, tenantId), inArray(locations.publicId, locationPublicIds)))
      .as("scoped");

    const after: SQL | undefined = cursor
      ? sql`(${scoped.createdAt}, ${scoped.publicId}) < (
          select c.created_at, c.public_id from ${attempts} c
          where c.tenant_id = ${tenantId} and c.public_id = ${cursor})`
      : undefined;

    const rows = await tx
      .select({
        paymentAttemptPublicId: scoped.publicId,
        refundedMinor: scoped.refunded,
        pendingMinor: scoped.pending,
        failedCount: scoped.failed,
        succeededInVersion: scoped.succeededInVersion,
        firstSucceededPublicId: scoped.firstSucceededPublicId,
        quotePublicId: quotes.publicId,
        basketPublicId: baskets.publicId,
        basketVersion: quotes.basketVersion,
        customerName: customerAuthUsers.name,
        customerEmail: customerAuthUsers.email,
        locationPublicId: locations.publicId,
        locationName: locations.name,
        storefrontPublicId: storefronts.publicId,
        storefrontName: storefronts.internalName,
        paymentStatus: attempts.status,
        processingOwner: attempts.processingOwner,
        provider: attempts.provider,
        providerMode: attempts.providerMode,
        amountMinor: attempts.amountMinor,
        currency: attempts.currency,
        createdAt: attempts.createdAt,
        paidAt: attempts.reconciledAt,
        needsReconciliation: attempts.needsReconciliation,
        quoteSnapshot: attempts.quoteSnapshot,
      })
      .from(scoped)
      .innerJoin(attempts, and(eq(attempts.tenantId, tenantId), eq(attempts.id, scoped.id)))
      .innerJoin(customerAuthUsers, eq(customerAuthUsers.id, attempts.customerUserId))
      .innerJoin(quotes, and(eq(quotes.tenantId, attempts.tenantId), eq(quotes.id, attempts.quoteId)))
      .innerJoin(baskets, and(eq(baskets.tenantId, attempts.tenantId), eq(baskets.id, attempts.basketId)))
      .innerJoin(
        locations,
        and(eq(locations.tenantId, baskets.tenantId), eq(locations.id, baskets.locationId)),
      )
      .innerJoin(
        storefronts,
        and(eq(storefronts.tenantId, baskets.tenantId), eq(storefronts.id, baskets.storefrontId)),
      )
      .where(after)
      .orderBy(desc(scoped.createdAt), desc(scoped.publicId))
      .limit(limit + 1);

    let summary: StaffOrdersSummary | null = null;
    if (!cursor) {
      const paid = sql`${scoped.status} = 'succeeded' and not ${scoped.needsReconciliation} and ${scoped.firstSucceededPublicId} = ${scoped.publicId}`;
      const exception = sql`${scoped.needsReconciliation} or ${scoped.status} in ('failed', 'unknown') or (${scoped.status} = 'succeeded' and ${scoped.succeededInVersion} > 1)`;
      const totals = await tx
        .select({
          currency: scoped.currency,
          attempts: sql<number>`count(*)`.mapWith(Number),
          paidOrders: sql<number>`count(*) filter (where ${paid})`.mapWith(Number),
          exceptions: sql<number>`count(*) filter (where ${exception})`.mapWith(Number),
          refundedMinor: sql<number>`coalesce(sum(${scoped.refunded}) filter (where ${paid}), 0)`.mapWith(Number),
          pendingMinor: sql<number>`coalesce(sum(${scoped.pending}) filter (where ${paid}), 0)`.mapWith(Number),
          failedCount: sql<number>`coalesce(sum(${scoped.failed}) filter (where ${paid}), 0)`.mapWith(Number),
          fullCount: sql<number>`count(*) filter (where ${paid} and ${scoped.refunded} > 0 and ${scoped.refunded} = ${scoped.amountMinor})`.mapWith(Number),
          partialCount: sql<number>`count(*) filter (where ${paid} and ${scoped.refunded} > 0 and ${scoped.refunded} < ${scoped.amountMinor})`.mapWith(Number),
          pendingCount: sql<number>`count(*) filter (where ${paid} and ${scoped.pending} > 0)`.mapWith(Number),
          revenueMinor: sql<number>`coalesce(sum(${scoped.amountMinor}) filter (where ${paid}), 0)`.mapWith(Number),
        })
        .from(scoped)
        .groupBy(scoped.currency)
        .orderBy(asc(scoped.currency));
      summary = {
        attempts: totals.reduce((sum, row) => sum + row.attempts, 0),
        paidOrders: totals.reduce((sum, row) => sum + row.paidOrders, 0),
        exceptions: totals.reduce((sum, row) => sum + row.exceptions, 0),
        financials: totals.filter((row) => row.paidOrders > 0).map((row) => ({
          currency: row.currency, grossMinor: row.revenueMinor, netMinor: row.revenueMinor - row.refundedMinor,
          refundedMinor: row.refundedMinor, pendingMinor: row.pendingMinor, failedCount: row.failedCount,
          fullCount: row.fullCount, partialCount: row.partialCount, pendingCount: row.pendingCount,
        })),
        revenue: totals
          .filter((row) => row.paidOrders > 0)
          .map((row) => ({ currency: row.currency, amountMinor: row.revenueMinor })),
      };
    }

    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    return {
      branch: selection,
      nextCursor: rows.length > limit && last ? encodeOrdersCursor(last.paymentAttemptPublicId) : null,
      summary,
      orders: pageRows.map((row): StaffOrder => {
        const snapshot = quoteSnapshot(row.quoteSnapshot);
        const paymentStatus = row.paymentStatus as CheckoutPaymentOutcomeStatus;
        const duplicatePayment = paymentStatus === "succeeded" && row.succeededInVersion > 1;
        return {
          paymentAttemptPublicId: row.paymentAttemptPublicId,
          refunds: { refundedMinor: row.refundedMinor, pendingMinor: row.pendingMinor, failedCount: row.failedCount },
          quotePublicId: row.quotePublicId,
          basketPublicId: row.basketPublicId,
          basketVersion: row.basketVersion,
          customerName: row.customerName ?? "",
          customerEmail: row.customerEmail,
          locationPublicId: row.locationPublicId,
          locationName: row.locationName,
          storefrontPublicId: row.storefrontPublicId,
          storefrontName: row.storefrontName,
          channel: "online_store",
          fulfilment: fulfilmentFromQuote(snapshot),
          paymentStatus,
          processingOwner: row.processingOwner,
          provider: row.provider,
          providerMode: row.providerMode,
          amountMinor: row.amountMinor,
          currency: row.currency,
          createdAt: toIso(row.createdAt) ?? "",
          paidAt: paymentStatus === "succeeded" ? toIso(row.paidAt) : null,
          needsReconciliation: row.needsReconciliation,
          exception: orderException({
            status: paymentStatus,
            needsReconciliation: row.needsReconciliation,
            duplicatePayment,
          }),
          duplicateOfPaymentAttemptPublicId:
            duplicatePayment && row.firstSucceededPublicId !== row.paymentAttemptPublicId
              ? row.firstSucceededPublicId
              : null,
          lines: orderLines(snapshot.lines),
        };
      }),
    };
  });
}
