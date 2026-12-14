import { and, desc, eq, inArray, or } from "drizzle-orm";

import type { DbClient } from "@/db/client";
import {
  storefrontCheckoutPaymentAttempts as attempts,
  storefrontCheckoutQuotes as quotes,
  storefrontCustomerBaskets as baskets,
} from "@/db/schema";
import {
  type BasketContextInput,
  CustomerBasketError,
  withCustomerBasketScope,
} from "@/lib/basket/customer-basket";
import { CheckoutConflictError } from "@/lib/checkout/checkout-conflict";
import type { SupportedCheckoutContractVersion } from "@/lib/checkout/storefront-checkout-contract";
import type { DbTransaction } from "@/lib/tenant/context";

// Both processors share one obligation per basket version. Settlement time,
// quote expiry and the current rollout flags cannot release that obligation.
export async function findBlockingPayment(
  tx: DbTransaction,
  scope: {
    tenantId: string;
    customerUserId: string;
    basketId: string;
    basketVersion: number;
  },
  resumeQuoteId?: string,
) {
  const [attempt] = await tx
    .select({
      id: attempts.id,
      paymentAttemptPublicId: attempts.publicId,
      quoteId: attempts.quoteId,
      quotePublicId: quotes.publicId,
      status: attempts.status,
      processingOwner: attempts.processingOwner,
    })
    .from(attempts)
    .innerJoin(
      quotes,
      and(
        eq(quotes.tenantId, attempts.tenantId),
        eq(quotes.id, attempts.quoteId),
        eq(quotes.basketId, attempts.basketId),
        eq(quotes.customerUserId, attempts.customerUserId),
      ),
    )
    .where(
      and(
        eq(attempts.tenantId, scope.tenantId),
        eq(attempts.customerUserId, scope.customerUserId),
        eq(attempts.basketId, scope.basketId),
        eq(quotes.basketVersion, scope.basketVersion),
        or(
          inArray(attempts.status, ["pending", "provider_handoff", "unknown", "succeeded"]),
          eq(attempts.needsReconciliation, true),
        ),
      ),
    )
    .orderBy(
      // Older basket versions could have more than one historical payment.
      ...(resumeQuoteId ? [desc(eq(attempts.quoteId, resumeQuoteId))] : []),
      desc(eq(attempts.status, "succeeded")),
      desc(attempts.createdAt),
      desc(attempts.id),
    )
    .limit(1);

  return attempt;
}

export async function readAuthenticatedPaymentObligation(
  db: DbClient,
  request: Request,
  context: BasketContextInput,
  input: {
    contractVersion: SupportedCheckoutContractVersion;
    basketPublicId: string;
    basketVersion: number;
  },
) {
  return withCustomerBasketScope(db, request, context, async (tx, scope) => {
    const [basket] = await tx
      .select({
        id: baskets.id,
        publicId: baskets.publicId,
        version: baskets.version,
        storefrontId: baskets.storefrontId,
        locationId: baskets.locationId,
        menuId: baskets.menuId,
      })
      .from(baskets)
      .where(
        and(
          eq(baskets.tenantId, scope.tenantId),
          eq(baskets.customerUserId, scope.customerUserId),
          eq(baskets.publicId, input.basketPublicId),
          eq(baskets.status, "active"),
        ),
      )
      .limit(1)
      .for("share");

    if (!basket) {
      throw new CustomerBasketError("Basket not found.", 404, "basketPublicId");
    }
    if (basket.storefrontId !== scope.binding.storefrontId) {
      throw new CustomerBasketError("Basket does not belong to this storefront.", 403, "storefrontPublicId");
    }
    if (basket.locationId !== scope.binding.locationId) {
      throw new CustomerBasketError("Basket does not belong to this location.", 403, "locationPublicId");
    }
    if (basket.version !== input.basketVersion || basket.menuId !== scope.binding.menuId) {
      throw new CheckoutConflictError(
        "basket_version_conflict",
        "Basket version conflict. Reload the basket and retry.",
        "basketVersion",
      );
    }

    const attempt = await findBlockingPayment(tx, {
      tenantId: scope.tenantId,
      customerUserId: scope.customerUserId,
      basketId: basket.id,
      basketVersion: basket.version,
    });

    return {
      contractVersion: input.contractVersion,
      state: !attempt ? "none" : attempt.status === "succeeded" ? "paid" : "open",
      paymentAttemptPublicId: attempt?.paymentAttemptPublicId ?? null,
      quotePublicId: attempt?.quotePublicId ?? null,
      basketPublicId: basket.publicId,
      basketVersion: basket.version,
    };
  });
}
