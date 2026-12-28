import { createHash, randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import type { DbClient } from "@/db/client";
import {
  storefrontCheckoutPaymentAttempts,
  storefrontCheckoutPaymentOperations,
  storefrontCheckoutQuotes,
  locations,
  storefrontCustomerBaskets,
  storefronts,
  tenants,
} from "@/db/schema";
import type { BasketContextInput } from "@/lib/basket/customer-basket";
import {
  CustomerBasketError,
  resolveCustomerAccountScope,
  withCustomerBasketScope,
} from "@/lib/basket/customer-basket";
import { CheckoutConflictError } from "@/lib/checkout/checkout-conflict";
import { findBlockingPayment } from "@/lib/checkout/payment-obligations";
import type { CheckoutQuoteResponse } from "@/lib/checkout/checkout-quote-contract";
import type { CheckoutPaymentAttemptResponse } from "@/lib/checkout/checkout-payment-contract";
import {
  readAllowedCheckoutReturnOrigins,
  readCheckoutPaymentConfig,
  resolveCheckoutRedirectUrls,
} from "@/lib/checkout/payment-config";
import {
  loadPublishedMenuSnapshot,
  resolvePublishedProductWithAvailability,
} from "@/lib/basket/menu-eligibility";
import {
  LegacyRedirectUnavailableError,
  resolveLegacyCheckoutRedirect,
  withStripeSessionPlaceholder,
} from "@/lib/checkout/legacy-redirect";
import { createStripeCheckoutSession } from "@/lib/checkout/stripe-provider";
import {
  isUnregisteredStorefrontCheckoutBlocked,
  UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE,
} from "@/lib/checkout/storefront-registration";
import type { EnvSource } from "@/lib/env";
import {
  PaymentsServiceConfigError,
  readPaymentsMerchantRuntime,
  readPaymentsServiceApiConfig,
  selectPilotMerchantForCheckout,
} from "@/lib/payments-service/config";
import {
  buildLegacyBusinessPaymentKey,
  buildServicePaymentKeys,
  LEGACY_QOS_OWNER,
  PAYMENTS_SERVICE_OWNER,
  reconcileServiceAttempt,
  submitServiceAttempt,
  type PaymentsServiceDeps,
} from "@/lib/payments-service/service-attempt";
import {
  configuredBinding,
  lockRouting,
  publishedConfigVersion,
} from "@/lib/payments-settings/routing";
import { isRedirectAllowed } from "@/lib/payments-service/client";
import { withTenantContext } from "@/lib/tenant/context";

const FORBIDDEN_CLIENT_FIELDS = [
  "amountMinor",
  "currency",
  "liveMode",
  "stripeAccountId",
  "providerAccountId",
  "paymentRouteId",
  "merchantReference",
  "merchantId",
  "processingOwner",
  "configVersion",
  "routeVersion",
  "providerMode",
  "provider",
] as const;

export class CheckoutPaymentError extends Error {
  readonly statusCode: number;
  readonly field?: string;
  readonly lineValidations?: Array<{
    productPublicId: string;
    reason: string;
  }>;

  constructor(
    message: string,
    statusCode = 400,
    field?: string,
    lineValidations?: CheckoutPaymentError["lineValidations"],
  ) {
    super(message);
    this.name = "CheckoutPaymentError";
    this.statusCode = statusCode;
    this.field = field;
    this.lineValidations = lineValidations;
  }
}

function generatePaymentAttemptPublicId() {
  return `pa_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function buildPaymentRequestHash(input: {
  quotePublicId: string;
  expectedQuoteVersion: number;
  returnUrl: string;
  cancelUrl: string;
}) {
  return createHash("sha256")
    .update(
      `${input.quotePublicId}:${input.expectedQuoteVersion}:${input.returnUrl}:${input.cancelUrl}`,
    )
    .digest("hex");
}

function assertNoForbiddenClientFields(body: Record<string, unknown>) {
  for (const field of FORBIDDEN_CLIENT_FIELDS) {
    if (field in body && body[field] !== undefined) {
      throw new CheckoutPaymentError(
        `${field} is server-authoritative and must not be supplied by the client.`,
        400,
        field,
      );
    }
  }
}

function parseRelativePath(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) {
    throw new CheckoutPaymentError(`${field} is required.`, 400, field);
  }

  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    throw new CheckoutPaymentError(
      `${field} must be a same-origin relative path starting with /.`,
      400,
      field,
    );
  }

  return trimmed;
}

export function assertReturnUrlAllowed(returnUrl: string, allowedOrigins: string[]) {
  let parsed: URL;
  try {
    parsed = new URL(returnUrl);
  } catch {
    throw new CheckoutPaymentError("returnUrl is invalid.", 400, "returnPath");
  }

  if (!allowedOrigins.includes(parsed.origin)) {
    throw new CheckoutPaymentError(
      "returnPath resolves to a disallowed origin.",
      400,
      "returnPath",
    );
  }
}

function buildPaymentAttemptResponse(input: {
  paymentAttemptPublicId: string;
  status: CheckoutPaymentAttemptResponse["status"];
  quote: CheckoutQuoteResponse;
  providerMode: "sandbox" | "fixture";
  handoff: CheckoutPaymentAttemptResponse["handoff"];
  processingOwner?: CheckoutPaymentAttemptResponse["processingOwner"];
}): CheckoutPaymentAttemptResponse {
  return {
    contractVersion: 1,
    paymentAttemptPublicId: input.paymentAttemptPublicId,
    status: input.status,
    quotePublicId: input.quote.quotePublicId,
    quoteVersion: input.quote.version,
    totalMinor: input.quote.totalMinor,
    currency: "AED",
    isTest: true,
    provider: "stripe",
    providerMode: input.providerMode,
    processingOwner: input.processingOwner ?? LEGACY_QOS_OWNER,
    handoff: input.handoff,
  };
}

async function validateQuoteLineEligibility(
  tx: DbClient,
  tenantId: string,
  menuId: string,
  locationId: string,
  quote: CheckoutQuoteResponse,
) {
  const snapshot = await loadPublishedMenuSnapshot(
    tx,
    tenantId,
    menuId,
    locationId,
  );
  const lineValidations: NonNullable<CheckoutPaymentError["lineValidations"]> =
    [];

  for (const line of quote.lines) {
    try {
      await resolvePublishedProductWithAvailability(tx, {
        tenantId,
        locationId,
        snapshot,
        productPublicId: line.productPublicId,
      });
    } catch (error) {
      lineValidations.push({
        productPublicId: line.productPublicId,
        reason:
          error instanceof Error
            ? error.message
            : "Product is no longer available for checkout.",
      });
    }
  }

  if (lineValidations.length > 0) {
    throw new CheckoutPaymentError(
      "Quote lines are no longer eligible for checkout.",
      409,
      "lines",
      lineValidations,
    );
  }
}

async function loadExistingPaymentOperation(
  tx: DbClient,
  tenantId: string,
  customerUserId: string,
  operationId: string,
) {
  const [existingOperation] = await tx
    .select({
      requestHash: storefrontCheckoutPaymentOperations.requestHash,
      responseSnapshot: storefrontCheckoutPaymentOperations.responseSnapshot,
      paymentAttemptId: storefrontCheckoutPaymentOperations.paymentAttemptId,
      basketId: storefrontCheckoutPaymentAttempts.basketId,
    })
    .from(storefrontCheckoutPaymentOperations)
    .innerJoin(
      storefrontCheckoutPaymentAttempts,
      and(
        eq(storefrontCheckoutPaymentAttempts.id, storefrontCheckoutPaymentOperations.paymentAttemptId),
        eq(storefrontCheckoutPaymentAttempts.tenantId, tenantId),
        eq(storefrontCheckoutPaymentAttempts.customerUserId, customerUserId),
      ),
    )
    .where(
      and(
        eq(storefrontCheckoutPaymentOperations.tenantId, tenantId),
        eq(storefrontCheckoutPaymentOperations.customerUserId, customerUserId),
        eq(storefrontCheckoutPaymentOperations.operationId, operationId),
      ),
    )
    .limit(1);

  return existingOperation;
}

/** Return only the existing sandbox session. Never persist a new operation or call a processor. */
async function resumeHostedCheckout(
  db: DbClient,
  request: Request,
  context: BasketContextInput,
  body: Record<string, unknown>,
): Promise<CheckoutPaymentAttemptResponse> {
  const { resumeAttemptId, quotePublicId, basketPublicId, basketVersion } = body;
  if (Object.keys(body).length !== 4 ||
      typeof resumeAttemptId !== "string" || !resumeAttemptId.trim() ||
      typeof quotePublicId !== "string" || !quotePublicId.trim() ||
      typeof basketPublicId !== "string" || !basketPublicId.trim() ||
      typeof basketVersion !== "number" || !Number.isSafeInteger(basketVersion) || basketVersion < 1) {
    throw new CheckoutPaymentError("Invalid checkout resume request.", 400);
  }
  return withCustomerBasketScope(db, request, context, async (tx, scope) => {
    const unavailable = () => new CheckoutPaymentError("Check payment status before continuing.", 409);
    const baskets = storefrontCustomerBaskets;
    const [basket] = await tx.select({ id: baskets.id }).from(baskets).where(and(
      eq(baskets.tenantId, scope.tenantId), eq(baskets.customerUserId, scope.customerUserId),
      eq(baskets.storefrontId, scope.binding.storefrontId), eq(baskets.locationId, scope.binding.locationId),
      eq(baskets.menuId, scope.binding.menuId), eq(baskets.status, "active"),
      eq(baskets.publicId, basketPublicId), eq(baskets.version, basketVersion),
    )).limit(1).for("share");
    if (!basket) throw unavailable();

    const blocking = await findBlockingPayment(tx, {
      tenantId: scope.tenantId, customerUserId: scope.customerUserId, basketId: basket.id, basketVersion,
    });
    if (!blocking || blocking.status !== "provider_handoff" || blocking.basketVersion !== basketVersion ||
        blocking.paymentAttemptPublicId !== resumeAttemptId || blocking.quotePublicId !== quotePublicId) {
      throw unavailable();
    }

    const attempts = storefrontCheckoutPaymentAttempts;
    const [attempt] = await tx.select().from(attempts).where(and(
      eq(attempts.tenantId, scope.tenantId), eq(attempts.customerUserId, scope.customerUserId),
      eq(attempts.basketId, basket.id), eq(attempts.id, blocking.id), eq(attempts.quoteId, blocking.quoteId),
      eq(attempts.publicId, resumeAttemptId), eq(attempts.status, "provider_handoff"),
      eq(attempts.providerMode, "sandbox"), eq(attempts.provider, "stripe"),
      eq(attempts.needsReconciliation, false),
    )).limit(1).for("share");
    if (!attempt) throw unavailable();
    const handoff = attempt.handoffSnapshot as Partial<CheckoutPaymentAttemptResponse["handoff"]> | null;
    const quote = attempt.quoteSnapshot as CheckoutQuoteResponse | null;
    if (!quote || quote.isTest !== true || quote.quotePublicId !== quotePublicId || quote.basketPublicId !== basketPublicId ||
        quote.basketVersion !== basketVersion || quote.totalMinor !== attempt.amountMinor ||
        quote.currency !== "AED" || attempt.currency !== "AED" ||
        handoff?.kind !== "hosted_checkout_url" || handoff.isLabelledFixture ||
        typeof handoff.url !== "string" || !isRedirectAllowed(handoff.url, ["checkout.stripe.com"]) ||
        !new URL(handoff.url).pathname.startsWith("/c/pay/cs_test_")) throw unavailable();

    return buildPaymentAttemptResponse({
      paymentAttemptPublicId: resumeAttemptId, status: "provider_handoff", quote, providerMode: "sandbox",
      processingOwner: attempt.processingOwner === PAYMENTS_SERVICE_OWNER ? PAYMENTS_SERVICE_OWNER : LEGACY_QOS_OWNER,
      handoff: {
        kind: "hosted_checkout_url", url: handoff.url, isLabelledFixture: false,
        sessionId: handoff.sessionId || resumeAttemptId,
      },
    });
  });
}

export async function createAuthenticatedPaymentAttempt(
  db: DbClient,
  request: Request,
  contextInput: BasketContextInput,
  body: Record<string, unknown>,
  deps: PaymentsServiceDeps & { env?: EnvSource } = {},
) {
  assertNoForbiddenClientFields(body);
  // Resume has no create fallback, even for a stale or malformed request.
  if (Object.hasOwn(body, "resumeAttemptId")) {
    return resumeHostedCheckout(db, request, contextInput, body);
  }
  const env = deps.env ?? process.env;

  if (typeof body.operationId !== "string" || !body.operationId.trim()) {
    throw new CheckoutPaymentError("operationId is required.", 400, "operationId");
  }

  if (typeof body.quotePublicId !== "string" || !body.quotePublicId.trim()) {
    throw new CheckoutPaymentError(
      "quotePublicId is required.",
      400,
      "quotePublicId",
    );
  }

  if (!Number.isInteger(body.expectedQuoteVersion)) {
    throw new CheckoutPaymentError(
      "expectedQuoteVersion must be an integer.",
      400,
      "expectedQuoteVersion",
    );
  }

  const operationId = body.operationId.trim();
  const quotePublicId = body.quotePublicId.trim();
  const expectedQuoteVersion = body.expectedQuoteVersion as number;
  const returnPath = parseRelativePath(body.returnPath, "returnPath");
  const cancelPath = parseRelativePath(body.cancelPath, "cancelPath");

  const paymentConfig = readCheckoutPaymentConfig();
  const allowedOrigins = readAllowedCheckoutReturnOrigins();
  const { returnUrl, cancelUrl } = resolveCheckoutRedirectUrls(
    paymentConfig,
    returnPath,
    cancelPath,
  );
  assertReturnUrlAllowed(returnUrl, allowedOrigins);
  assertReturnUrlAllowed(cancelUrl, allowedOrigins);

  const requestHash = buildPaymentRequestHash({
    quotePublicId,
    expectedQuoteVersion,
    returnUrl,
    cancelUrl,
  });

  const accountContext = await resolveCustomerAccountScope(
    db,
    request,
    contextInput,
  );

  const replay = await withTenantContext(
    db,
    accountContext.tenantId,
    async (tx) =>
      loadExistingPaymentOperation(
        tx,
        accountContext.tenantId,
        accountContext.customerUserId,
        operationId,
      ),
  );

  if (replay) {
    if (replay.requestHash !== requestHash) {
      throw new CheckoutConflictError(
        "conflicting_operation",
        "operationId was already used with a different payment request.",
        "operationId",
      );
    }

    if (!accountContext.basketId || replay.basketId !== accountContext.basketId) {
      throw new CheckoutPaymentError("Payment attempt not found.", 404, "quotePublicId");
    }

    const snapshot = replay.responseSnapshot as CheckoutPaymentAttemptResponse;
    const response = snapshot.processingOwner === PAYMENTS_SERVICE_OWNER && snapshot.status !== "provider_handoff"
      ? await resumeServiceAttempt(db, accountContext.tenantId, replay.paymentAttemptId, deps)
      : snapshot;
    return guardHostedHandoff(db, accountContext.tenantId, accountContext.customerUserId, response);
  }

  const pendingAttempt = await withTenantContext(
    db,
    accountContext.tenantId,
    async (tx) => {
      const [quoteRow] = await tx
        .select()
        .from(storefrontCheckoutQuotes)
        .where(
          and(
            eq(storefrontCheckoutQuotes.tenantId, accountContext.tenantId),
            eq(storefrontCheckoutQuotes.publicId, quotePublicId),
          ),
        )
        .limit(1)
        .for("update");

      if (!quoteRow || quoteRow.customerUserId !== accountContext.customerUserId) {
        throw new CheckoutPaymentError("Checkout quote not found.", 404, "quotePublicId");
      }

      if (!quoteRow.isTest) {
        throw new CheckoutPaymentError(
          "Only test checkout quotes can initiate sandbox payments in Phase 1.",
          403,
          "quotePublicId",
        );
      }

      if (quoteRow.version !== expectedQuoteVersion) {
        throw new CheckoutConflictError(
          "quote_version_conflict",
          "Quote version conflict. Request a fresh quote and retry.",
          "expectedQuoteVersion",
        );
      }

      // Separate tabs can have distinct quotes for one basket version. Lock
      // their common basket until the attempt is reserved, before any I/O
      // with either processor.
      const [basket] = await tx
        .select()
        .from(storefrontCustomerBaskets)
        .where(
          and(
            eq(storefrontCustomerBaskets.tenantId, accountContext.tenantId),
            eq(storefrontCustomerBaskets.id, quoteRow.basketId),
            eq(storefrontCustomerBaskets.customerUserId, accountContext.customerUserId),
          ),
        )
        .limit(1)
        .for("update");

      if (!basket || basket.status !== "active") {
        throw new CheckoutPaymentError("Basket not found.", 404);
      }

      const [storefront] = await tx
        .select({ publicId: storefronts.publicId })
        .from(storefronts)
        .where(
          and(
            eq(storefronts.tenantId, accountContext.tenantId),
            eq(storefronts.id, basket.storefrontId),
          ),
        )
        .limit(1);

      if (
        !storefront ||
        storefront.publicId !== contextInput.storefrontPublicId.trim()
      ) {
        throw new CheckoutPaymentError(
          "Checkout quote does not belong to the requested storefront.",
          403,
          "storefrontPublicId",
        );
      }

      const [location] = await tx
        .select({ publicId: locations.publicId })
        .from(locations)
        .where(
          and(
            eq(locations.tenantId, accountContext.tenantId),
            eq(locations.id, basket.locationId),
          ),
        )
        .limit(1);

      if (
        !location ||
        location.publicId !== contextInput.locationPublicId.trim()
      ) {
        throw new CheckoutPaymentError(
          "Checkout quote does not belong to the requested location.",
          403,
          "locationPublicId",
        );
      }

      const [tenant] = await tx
        .select({ publicId: tenants.publicId })
        .from(tenants)
        .where(eq(tenants.id, accountContext.tenantId))
        .limit(1);

      // A status read is only a snapshot. Recheck under the common basket
      // lock, including after settlement and before reporting quote expiry.
      const conflictingAttempt = await findBlockingPayment(
        tx,
        {
          tenantId: accountContext.tenantId,
          customerUserId: accountContext.customerUserId,
          basketId: basket.id,
          basketVersion: quoteRow.basketVersion,
        },
        quoteRow.id,
      );

      if (
        conflictingAttempt?.processingOwner === PAYMENTS_SERVICE_OWNER &&
        conflictingAttempt.quoteId === quoteRow.id
      ) {
        return { owner: "resume" as const, attemptId: conflictingAttempt.id };
      }

      // A stale quote may still recover its own payment. Do not attach
      // another version's newly accepted payment to that old request.
      if (basket.version !== quoteRow.basketVersion && conflictingAttempt?.basketVersion !== quoteRow.basketVersion) {
        throw new CheckoutConflictError(
          "basket_version_conflict",
          "Basket version conflict. Reload the basket and retry.",
          "basketVersion",
        );
      }

      if (conflictingAttempt) {
        const sameVersion = conflictingAttempt.basketVersion === quoteRow.basketVersion;
        const paid = sameVersion && conflictingAttempt.status === "succeeded";
        throw new CheckoutConflictError(
          paid ? "already_paid" : "payment_open",
          paid
            ? "This checkout has already been paid."
            : "A payment for this basket is still being confirmed. Check its status before trying again.",
          "quotePublicId",
          sameVersion ? conflictingAttempt : {
            ...conflictingAttempt, blockingBasketVersion: conflictingAttempt.basketVersion,
          },
        );
      }

      if (quoteRow.expiresAt.getTime() <= Date.now()) {
        throw new CheckoutConflictError(
          "quote_expired",
          "Checkout quote has expired.",
          "quotePublicId",
        );
      }

      const quote = quoteRow.snapshot as CheckoutQuoteResponse;

      if (quote.totalMinor <= 0) {
        throw new CheckoutPaymentError(
          "Checkout quote total must be greater than zero.",
          400,
          "quotePublicId",
        );
      }

      await validateQuoteLineEligibility(
        tx,
        accountContext.tenantId,
        basket.menuId,
        basket.locationId,
        quote,
      );

      // Existing attempts above always drain under their original owner.
      // Only a genuinely new obligation consults the current publication.
      await lockRouting(tx, basket.storefrontId, false);
      const configured = tenant ? await configuredBinding(tx, accountContext.tenantId, {
        tenantPublicId: tenant.publicId, storefrontPublicId: storefront.publicId, storefrontId: basket.storefrontId,
      }, env) : null;
      if (configured) {
        if (!configured.route || configured.binding.operator.newCheckoutsBlocked) {
          throw new CheckoutPaymentError("Payments are temporarily unavailable for this storefront.", 503);
        }
        if (!configured.locationPublicIds.includes(location.publicId)) {
          throw new CheckoutPaymentError("Checkout is unavailable at this location.", 403, "locationPublicId");
        }
      }
      if (
        !configured && isUnregisteredStorefrontCheckoutBlocked(
          { tenantPublicId: tenant?.publicId, storefrontPublicId: storefront.publicId },
          paymentConfig,
        )
      ) {
        throw new CheckoutPaymentError(
          UNREGISTERED_STOREFRONT_CHECKOUT_MESSAGE,
          403,
          "storefrontPublicId",
        );
      }

      const pins = configured?.route ? {
        paymentRouteId: configured.route.id,
        configVersion: await publishedConfigVersion(tx, accountContext.tenantId, basket.storefrontId),
        providerAccountId: configured.route.processingOwner === PAYMENTS_SERVICE_OWNER
          ? configured.route.providerAccountId : null,
      } : {};
      const pilotMerchant = !configured && tenant
        ? selectPilotMerchantForCheckout({
            tenantPublicId: tenant.publicId, storefrontPublicId: storefront.publicId, locationPublicId: location.publicId,
          }, env)
        : null;

      const paymentAttemptPublicId = generatePaymentAttemptPublicId();

      if (tenant && (pilotMerchant || configured?.route?.processingOwner === PAYMENTS_SERVICE_OWNER)) {
        if (quote.currency !== "AED") {
          throw new CheckoutConflictError(
            "unsupported_currency",
            "Payments pilot checkout requires an AED quote.",
            "quotePublicId",
          );
        }

        let merchantRuntime;
        try {
          readPaymentsServiceApiConfig(env);
          merchantRuntime = configured ? {
            merchantReference: configured.merchant.merchantReference,
            returnUrl: configured.binding.operator.returnUrl!,
            cancelUrl: configured.binding.operator.cancelUrl!,
          } : readPaymentsMerchantRuntime(pilotMerchant!.key, env);
        } catch (error) {
          if (error instanceof PaymentsServiceConfigError) {
            throw new CheckoutPaymentError(
              "Payments are temporarily unavailable for this storefront.",
              503,
            );
          }
          throw error;
        }

        const keys = buildServicePaymentKeys(tenant.publicId, paymentAttemptPublicId);
        const [serviceAttempt] = await tx
          .insert(storefrontCheckoutPaymentAttempts)
          .values({
            tenantId: accountContext.tenantId,
            customerUserId: accountContext.customerUserId,
            quoteId: quoteRow.id,
            basketId: basket.id,
            publicId: paymentAttemptPublicId,
            status: "pending",
            provider: "stripe",
            providerMode: "sandbox",
            amountMinor: quote.totalMinor,
            currency: quote.currency,
            quoteSnapshot: quote,
            providerIdempotencyKey: keys.idempotencyKey,
            returnUrl: merchantRuntime.returnUrl,
            cancelUrl: merchantRuntime.cancelUrl,
            processingOwner: PAYMENTS_SERVICE_OWNER,
            businessPaymentKey: keys.businessPaymentKey,
            ...pins,
            paymentsMerchantKey: configured?.merchant.merchantKey ?? pilotMerchant!.key,
            paymentsMerchantReference: merchantRuntime.merchantReference,
            paymentsIdempotencyKey: keys.idempotencyKey,
          })
          .returning();

        return {
          owner: PAYMENTS_SERVICE_OWNER,
          attemptId: serviceAttempt.id,
          paymentAttemptPublicId: serviceAttempt.publicId,
          quote,
          serviceAttempt,
        };
      }

      let legacyRedirect;
      try {
        legacyRedirect = configured ? {
          returnUrl: withStripeSessionPlaceholder(configured.binding.operator.returnUrl!),
          cancelUrl: configured.binding.operator.cancelUrl!,
        } : resolveLegacyCheckoutRedirect(
          { tenantPublicId: tenant?.publicId, storefrontPublicId: storefront.publicId },
          { returnUrl, cancelUrl },
          env,
        );
      } catch (error) {
        if (error instanceof LegacyRedirectUnavailableError) {
          throw new CheckoutPaymentError(
            "Payments are temporarily unavailable for this storefront. No payment was taken.",
            503,
          );
        }
        throw error;
      }

      const providerIdempotencyKey = `${accountContext.tenantId}:${operationId}`;

      const [attemptRow] = await tx
        .insert(storefrontCheckoutPaymentAttempts)
        .values({
          tenantId: accountContext.tenantId,
          customerUserId: accountContext.customerUserId,
          quoteId: quoteRow.id,
          basketId: basket.id,
          publicId: paymentAttemptPublicId,
          status: "pending",
          provider: "stripe",
          providerMode: paymentConfig.stripeSecretKey ? "sandbox" : "fixture",
          amountMinor: quote.totalMinor,
          currency: quote.currency,
          quoteSnapshot: quote,
          providerIdempotencyKey,
          returnUrl: legacyRedirect.returnUrl,
          cancelUrl: legacyRedirect.cancelUrl,
          processingOwner: LEGACY_QOS_OWNER,
          ...pins,
          businessPaymentKey: buildLegacyBusinessPaymentKey(paymentAttemptPublicId),
        })
        .returning({
          id: storefrontCheckoutPaymentAttempts.id,
          publicId: storefrontCheckoutPaymentAttempts.publicId,
        });

      return {
        owner: LEGACY_QOS_OWNER,
        attemptId: attemptRow.id,
        paymentAttemptPublicId: attemptRow.publicId,
        quote,
        providerIdempotencyKey,
        legacyRedirect,
        redirectAllowlist: configured?.binding.operator.redirectAllowlist,
      };
    },
  );

  if (pendingAttempt.owner === "resume") {
    const response = await resumeServiceAttempt(
      db,
      accountContext.tenantId,
      pendingAttempt.attemptId,
      deps,
    );
    return persistPaymentOperation(
      db,
      accountContext.tenantId,
      accountContext.customerUserId,
      operationId,
      requestHash,
      pendingAttempt.attemptId,
      response,
    );
  }

  if (pendingAttempt.owner === PAYMENTS_SERVICE_OWNER) {
    const submission = await submitServiceAttempt(db, pendingAttempt.serviceAttempt, deps);

    if (submission.kind === "rejected") {
      throw new CheckoutPaymentError(
        "Payments are temporarily unavailable for this storefront. No payment was taken.",
        503,
      );
    }

    const serviceAttempt = pendingAttempt.serviceAttempt;
    const redirectUrl = submission.kind === "handoff" ? submission.redirectUrl : null;
    const responseStatus: CheckoutPaymentAttemptResponse["status"] =
      submission.kind !== "handoff" || submission.status === "unknown"
        ? "unknown"
        : redirectUrl && submission.status === "provider_handoff"
          ? "provider_handoff"
          : "pending";

    const response = buildPaymentAttemptResponse({
      paymentAttemptPublicId: serviceAttempt.publicId,
      status: responseStatus,
      quote: pendingAttempt.quote,
      providerMode: "sandbox",
      processingOwner: PAYMENTS_SERVICE_OWNER,
      handoff: {
        kind: "hosted_checkout_url",
        url: responseStatus === "provider_handoff" && redirectUrl ? redirectUrl : serviceAttempt.returnUrl,
        sessionId: serviceAttempt.publicId,
        isLabelledFixture: false,
      },
    });

    return persistPaymentOperation(
      db,
      accountContext.tenantId,
      accountContext.customerUserId,
      operationId,
      requestHash,
      pendingAttempt.attemptId,
      response,
    );
  }

  let providerResult;
  try {
    providerResult = await createStripeCheckoutSession({
      paymentAttemptPublicId: pendingAttempt.paymentAttemptPublicId,
      quotePublicId,
      tenantId: accountContext.tenantId,
      customerUserId: accountContext.customerUserId,
      quote: pendingAttempt.quote,
      returnUrl: pendingAttempt.legacyRedirect.returnUrl,
      cancelUrl: pendingAttempt.legacyRedirect.cancelUrl,
      idempotencyKey: pendingAttempt.providerIdempotencyKey,
    });
    if (pendingAttempt.redirectAllowlist && providerResult.providerMode === "sandbox" &&
        !isRedirectAllowed(providerResult.handoff.url, pendingAttempt.redirectAllowlist)) {
      throw new Error("Unexpected checkout host");
    }
  } catch {
    await withTenantContext(db, accountContext.tenantId, async (tx) => {
      await tx
        .update(storefrontCheckoutPaymentAttempts)
        .set({
          status: "unknown",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(storefrontCheckoutPaymentAttempts.tenantId, accountContext.tenantId),
            // A verified callback can win the race with a lost create response.
            eq(storefrontCheckoutPaymentAttempts.status, "pending"),
            eq(
              storefrontCheckoutPaymentAttempts.publicId,
              pendingAttempt.paymentAttemptPublicId,
            ),
          ),
        );
    });

    const response = buildPaymentAttemptResponse({
      paymentAttemptPublicId: pendingAttempt.paymentAttemptPublicId,
      status: "unknown",
      quote: pendingAttempt.quote,
      providerMode: paymentConfig.stripeSecretKey ? "sandbox" : "fixture",
      handoff: {
        kind: paymentConfig.stripeSecretKey ? "hosted_checkout_url" : "fixture",
        url: pendingAttempt.legacyRedirect.returnUrl,
        sessionId: `unknown_${pendingAttempt.paymentAttemptPublicId}`,
        isLabelledFixture: !paymentConfig.stripeSecretKey,
      },
    });

    return persistPaymentOperation(
      db,
      accountContext.tenantId,
      accountContext.customerUserId,
      operationId,
      requestHash,
      pendingAttempt.attemptId,
      response,
    );
  }

  const [opened] = await withTenantContext(db, accountContext.tenantId, (tx) =>
    tx
      .update(storefrontCheckoutPaymentAttempts)
      .set({
        status: "provider_handoff",
        providerMode: providerResult.providerMode,
        providerReference: providerResult.providerReference,
        handoffSnapshot: providerResult.handoff,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(storefrontCheckoutPaymentAttempts.tenantId, accountContext.tenantId),
          eq(storefrontCheckoutPaymentAttempts.status, "pending"),
          eq(
            storefrontCheckoutPaymentAttempts.publicId,
            pendingAttempt.paymentAttemptPublicId,
          ),
        ),
      )
      .returning({ id: storefrontCheckoutPaymentAttempts.id }),
  );

  // If a callback already settled the payment, send the customer to status
  // instead of re-opening the provider session.
  const response = buildPaymentAttemptResponse({
    paymentAttemptPublicId: pendingAttempt.paymentAttemptPublicId,
    status: opened ? "provider_handoff" : "pending",
    quote: pendingAttempt.quote,
    providerMode: providerResult.providerMode,
    handoff: opened
      ? providerResult.handoff
      : { ...providerResult.handoff, url: pendingAttempt.legacyRedirect.returnUrl },
  });

  return persistPaymentOperation(
    db,
    accountContext.tenantId,
    accountContext.customerUserId,
    operationId,
    requestHash,
    pendingAttempt.attemptId,
    response,
  );
}

async function loadAttemptById(db: DbClient, tenantId: string, attemptId: string) {
  const [attempt] = await withTenantContext(db, tenantId, (tx) =>
    tx
      .select()
      .from(storefrontCheckoutPaymentAttempts)
      .where(
        and(
          eq(storefrontCheckoutPaymentAttempts.tenantId, tenantId),
          eq(storefrontCheckoutPaymentAttempts.id, attemptId),
        ),
      )
      .limit(1),
  );

  if (!attempt) {
    throw new CheckoutPaymentError("Payment attempt not found.", 404);
  }

  return attempt;
}

/**
 * A customer retry for a quote whose Payments obligation is unresolved keeps
 * the original attempt. Payments replays the create with next_action null, so
 * QOS reconciles and shows the pending state instead of starting a payment.
 * A hosted URL is offered again only if the first create response stored it.
 */
async function resumeServiceAttempt(
  db: DbClient,
  tenantId: string,
  attemptId: string,
  deps: PaymentsServiceDeps,
): Promise<CheckoutPaymentAttemptResponse> {
  await reconcileServiceAttempt(db, await loadAttemptById(db, tenantId, attemptId), deps);
  const attempt = await loadAttemptById(db, tenantId, attemptId);

  const stored = attempt.handoffSnapshot as { kind?: string; url?: unknown } | null;
  const hostedUrl =
    attempt.status === "provider_handoff" &&
    stored?.kind === "hosted_checkout_url" &&
    typeof stored.url === "string"
      ? stored.url
      : null;

  return buildPaymentAttemptResponse({
    paymentAttemptPublicId: attempt.publicId,
    status: hostedUrl ? "provider_handoff" : "pending",
    quote: attempt.quoteSnapshot as CheckoutQuoteResponse,
    providerMode: "sandbox",
    processingOwner: PAYMENTS_SERVICE_OWNER,
    handoff: {
      kind: "hosted_checkout_url",
      url: hostedUrl ?? attempt.returnUrl,
      sessionId: attempt.publicId,
      isLabelledFixture: false,
    },
  });
}

// Do not hold a basket lock across network I/O. Recheck the original binding
// after provider acceptance and on every replay, including cached responses.
// The operation remains idempotent. A stale or settled attempt only gets a
// status lookup, with neither the hosted URL nor its provider session ID.
async function guardHostedHandoff(
  db: DbClient,
  tenantId: string,
  customerUserId: string,
  response: CheckoutPaymentAttemptResponse,
): Promise<CheckoutPaymentAttemptResponse> {
  if (response.status !== "provider_handoff") return response;
  const attempts = storefrontCheckoutPaymentAttempts;
  const baskets = storefrontCustomerBaskets;
  const quotes = storefrontCheckoutQuotes;
  const [current] = await withTenantContext(db, tenantId, (tx) =>
    tx.select({
      returnUrl: attempts.returnUrl,
      status: attempts.status,
      needsReconciliation: attempts.needsReconciliation,
      basketStatus: baskets.status,
      version: baskets.version,
      quotedVersion: quotes.basketVersion,
    }).from(attempts)
      .innerJoin(quotes, and(
        eq(quotes.tenantId, attempts.tenantId), eq(quotes.customerUserId, attempts.customerUserId),
        eq(quotes.basketId, attempts.basketId), eq(quotes.id, attempts.quoteId),
      ))
      .innerJoin(baskets, and(
        eq(baskets.tenantId, attempts.tenantId), eq(baskets.customerUserId, attempts.customerUserId),
        eq(baskets.id, attempts.basketId),
      ))
      .where(and(
        eq(attempts.tenantId, tenantId), eq(attempts.customerUserId, customerUserId),
        eq(attempts.publicId, response.paymentAttemptPublicId), eq(quotes.publicId, response.quotePublicId),
      ))
      .limit(1),
  );
  if (!current) throw new CheckoutPaymentError("Payment attempt not found.", 404);
  if (current.basketStatus === "active" && current.version === current.quotedVersion &&
      current.status === "provider_handoff" && !current.needsReconciliation) return response;
  return {
    ...response,
    status: "pending",
    handoff: { ...response.handoff, url: current.returnUrl, sessionId: response.paymentAttemptPublicId },
  };
}

async function persistPaymentOperation(
  db: DbClient,
  tenantId: string,
  customerUserId: string,
  operationId: string,
  requestHash: string,
  paymentAttemptId: string,
  response: CheckoutPaymentAttemptResponse,
): Promise<CheckoutPaymentAttemptResponse> {
  try {
    await withTenantContext(db, tenantId, async (tx) => {
      await tx.insert(storefrontCheckoutPaymentOperations).values({
        tenantId,
        customerUserId,
        operationId,
        requestHash,
        paymentAttemptId,
        responseSnapshot: response,
      });
    });
  } catch {
    const replay = await withTenantContext(db, tenantId, async (tx) =>
      loadExistingPaymentOperation(tx, tenantId, customerUserId, operationId),
    );

    if (replay) {
      if (replay.requestHash !== requestHash) {
        throw new CheckoutConflictError(
          "conflicting_operation",
          "operationId was already used with a different payment request.",
          "operationId",
        );
      }

      if (replay.basketId !== (await loadAttemptById(db, tenantId, paymentAttemptId)).basketId) {
        throw new CheckoutPaymentError("Payment attempt not found.", 404, "quotePublicId");
      }
      return guardHostedHandoff(db, tenantId, customerUserId, replay.responseSnapshot as CheckoutPaymentAttemptResponse);
    }

    throw new CheckoutPaymentError(
      "Payment attempt could not be persisted for idempotent replay.",
      500,
    );
  }
  return guardHostedHandoff(db, tenantId, customerUserId, response);
}

export function checkoutPaymentPrivateCacheControl() {
  return {
    "Cache-Control": "private, no-store",
    Vary: "Cookie",
  };
}

export { CustomerBasketError };
