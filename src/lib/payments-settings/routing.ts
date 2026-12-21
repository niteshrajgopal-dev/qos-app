import { expectedPublication, publicationEvidence } from "@/lib/payments-service/publication";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  locations, storefrontDomains, storefrontLocations, storefrontPaymentMerchants as merchants,
  storefrontCheckoutPaymentAttempts, storefrontCustomerBaskets as baskets, storefronts,
  storefrontPaymentRoutes as routes, storefrontPaymentSettings, tenants,
} from "@/db/schema";
import { assertSandboxStripeRuntimeReady, readCheckoutPaymentConfig } from "@/lib/checkout/payment-config";
import type { EnvSource } from "@/lib/env";
import { readPaymentsServiceApiConfig } from "@/lib/payments-service/config";
import type { OperatorPaymentSettings, PaymentSettingsScope } from "./contract";
import { resolveOperatorPaymentBinding } from "./operator-binding";
import type { DbTransaction } from "@/lib/tenant/context";

// V1 is deliberately confined to the tested AED card flow. A malformed or
// unsupported publication disables new attempts, never the existing inbox.
export const routePolicy = z.strictObject({
  schemaVersion: z.literal(1),
  publication: publicationEvidence.optional(),
  environment: z.literal("sandbox"),
  provider: z.literal("stripe"),
  currency: z.literal("AED"),
  locationPublicIds: z.array(z.string().regex(/^loc_[a-zA-Z0-9_-]+$/)).nonempty()
    .refine(ids => new Set(ids).size === ids.length),
  returnUrl: z.string(),
  cancelUrl: z.string(),
  redirectAllowlist: z.tuple([z.literal("checkout.stripe.com")]),
  hostedCheckout: z.literal(true),
  card: z.literal(true),
  refunds: z.boolean(),
  partialRefunds: z.boolean(),
}).refine(p => !p.partialRefunds || p.refunds);

export type RoutePolicy = z.infer<typeof routePolicy>;
type StoreScope = { tenantPublicId: string; storefrontPublicId: string; storefrontId: string };
type Binding = { scope: PaymentSettingsScope; operator: OperatorPaymentSettings };

export async function readRoute(
  tx: DbTransaction, tenantId: string, storefrontId: string,
) {
  const [row] = await tx.select({ merchant: merchants, route: routes })
    .from(merchants)
    .leftJoin(routes, and(eq(routes.tenantId, merchants.tenantId), eq(routes.storefrontId, merchants.storefrontId)))
    .where(and(eq(merchants.tenantId, tenantId), eq(merchants.storefrontId, storefrontId)))
    .orderBy(desc(routes.routeVersion)).limit(1);
  return row ?? null;
}

export async function registeredReturnHost(
  tx: DbTransaction, tenantId: string, storefrontId: string, urls: { returnUrl: string; cancelUrl: string },
) {
  let hostname: string;
  try {
    hostname = new URL(urls.returnUrl).hostname;
  } catch {
    return false;
  }
  // Compare the entire strings. URL normalization must not accept credentials,
  // alternate ports, fragments, encoded paths or a nested redirect parameter.
  if (urls.returnUrl !== "https://" + hostname + "/checkout/success" ||
      urls.cancelUrl !== "https://" + hostname + "/checkout/cancelled") return false;
  const domains = storefrontDomains;
  const [domain] = await tx.select({ id: domains.id }).from(domains).where(and(
    eq(domains.tenantId, tenantId), eq(domains.storefrontId, storefrontId),
    eq(domains.hostname, hostname), eq(domains.lifecycleStatus, "active"),
    or(eq(domains.verificationStatus, "verified"),
      and(eq(domains.domainType, "platform_subdomain"), eq(domains.verificationStatus, "pending"))),
  )).limit(1);
  return !!domain;
}

export async function boundBranches(tx: DbTransaction, tenantId: string, storefrontId: string) {
  const links = storefrontLocations;
  return tx.select({ publicId: locations.publicId, status: locations.status, slug: locations.slug })
    .from(links)
    .innerJoin(locations, and(eq(locations.tenantId, links.tenantId), eq(locations.id, links.locationId)))
    .where(and(eq(links.tenantId, tenantId), eq(links.storefrontId, storefrontId)))
    .orderBy(locations.publicId);
}

function legacyReady(env: EnvSource) {
  try {
    const config = readCheckoutPaymentConfig(env);
    assertSandboxStripeRuntimeReady(config);
    return !!config.stripeSecretKey;
  } catch {
    return false;
  }
}

function serviceReady(applicationId: string, env: EnvSource) {
  try {
    const config = readPaymentsServiceApiConfig(env);
    return config.applicationId === applicationId && config.allowedRedirectHosts.includes("checkout.stripe.com");
  } catch {
    return false;
  }
}

/** The same decision drives the public view, staff preview and reservation. */
export async function configuredBinding(
  tx: DbTransaction, tenantId: string, store: StoreScope, env: EnvSource,
) {
  const row = await readRoute(tx, tenantId, store.storefrontId);
  if (!row) return null;
  const { merchant, route } = row;
  const policy = routePolicy.safeParse(route?.policy).data;
  const [tenant] = await tx.select({ currency: tenants.baseCurrency, status: tenants.status })
    .from(tenants).innerJoin(storefronts, eq(storefronts.tenantId, tenants.id))
    .where(and(eq(tenants.id, tenantId), eq(storefronts.id, store.storefrontId),
      eq(tenants.publicId, store.tenantPublicId), eq(storefronts.publicId, store.storefrontPublicId),
      eq(storefronts.status, "active"))).limit(1);
  const valid = !!policy && tenant?.currency === "AED" && tenant.status === "active" &&
    await registeredReturnHost(tx, tenantId, store.storefrontId, policy);
  const service = route?.processingOwner === "payments_service";
  const legacyAvailable = valid && legacyReady(env);
  const ready = valid && !!route && (service ? !!policy?.publication && serviceReady(merchant.applicationId, env) : legacyAvailable);
  const branches = await boundBranches(tx, tenantId, store.storefrontId);
  const locationPublicIds = branches.filter(branch =>
    branch.status === "active" && policy?.locationPublicIds.includes(branch.publicId),
  ).map(branch => branch.publicId);
  const binding: Binding = {
    scope: {
      tenantPublicId: store.tenantPublicId,
      storefrontPublicId: store.storefrontPublicId,
      authorizedBranches: { mode: "listed", locationPublicIds },
    },
    operator: {
      registration: "registered", bindingKey: merchant.merchantKey,
      routeVersion: route?.routeVersion ?? 0,
      environment: "sandbox", currency: { code: "AED", exponent: 2 },
      processingOwner: route?.processingOwner ?? "legacy_qos", pilotEnabled: service,
      merchantReference: merchant.merchantReference, merchantId: merchant.merchantId,
      provider: "stripe", providerAccountId: route?.providerAccountId ?? null,
      returnUrl: valid ? policy.returnUrl : null,
      cancelUrl: valid ? policy.cancelUrl : null,
      redirectAllowlist: valid ? policy.redirectAllowlist : [],
      capabilities: {
        hostedCheckout: valid ? "enabled" : "disabled",
        refunds: policy?.refunds ? "enabled" : "disabled",
        partialRefunds: policy?.partialRefunds ? "enabled" : "disabled",
        paymentMethods: { card: valid ? "enabled" : "disabled", apple_pay: "unconfirmed", google_pay: "unconfirmed" },
      },
      configurationComplete: ready,
      missingConfiguration: ready ? [] : ["Published payment route unavailable"],
      newCheckoutsBlocked: !ready,
      legacyCheckoutReturn: { source: "storefront_urls", ready: legacyAvailable },
    },
  };
  return { binding, route, merchant, locationPublicIds };
}

export async function readOperatorBinding(
  tx: DbTransaction, tenantId: string, store: StoreScope, env: EnvSource,
) {
  return (await configuredBinding(tx, tenantId, store, env))?.binding ?? resolveOperatorPaymentBinding(store, env);
}

export async function publishedConfigVersion(tx: DbTransaction, tenantId: string, storefrontId: string) {
  const settings = storefrontPaymentSettings;
  const [published] = await tx.select({ version: settings.configVersion }).from(settings)
    .where(and(eq(settings.tenantId, tenantId), eq(settings.storefrontId, storefrontId), eq(settings.state, "published")))
    .orderBy(desc(settings.configVersion)).limit(1);
  return published?.version ?? 0;
}

// Owner switches and first adoption serialize with reservation, without
// holding a lock across any provider call. Readers can proceed concurrently.
export async function lockRouting(tx: DbTransaction, storefrontId: string, write: boolean) {
  const key = sql`hashtextextended('qos.payment.route:' || ${storefrontId}::text, 0)`;
  await tx.execute(write ? sql`select pg_advisory_xact_lock(${key})` : sql`select pg_advisory_xact_lock_shared(${key})`);
}

/** Resolve the immutable version, regardless of the current owner, flags or
 * active branch list. A different Payments application cannot replay a create. */
export async function pinnedServicePolicy(
  tx: DbTransaction, attempt: typeof storefrontCheckoutPaymentAttempts.$inferSelect,
) {
  if (!attempt.paymentRouteId || !attempt.providerAccountId ||
      !attempt.paymentsMerchantKey || !attempt.paymentsMerchantReference) return null;
  const [record] = await tx.select({
    policy: routes.policy, applicationId: merchants.applicationId, merchantId: merchants.merchantId,
    bindingVersion: routes.bindingVersion, providerAccountId: routes.providerAccountId,
  })
    .from(routes).innerJoin(merchants, and(
      eq(merchants.tenantId, routes.tenantId), eq(merchants.storefrontId, routes.storefrontId),
    )).innerJoin(baskets, and(
      eq(baskets.tenantId, routes.tenantId), eq(baskets.storefrontId, routes.storefrontId),
    )).where(and(
      eq(baskets.id, attempt.basketId), eq(routes.tenantId, attempt.tenantId), eq(routes.id, attempt.paymentRouteId),
      eq(routes.providerAccountId, attempt.providerAccountId), eq(routes.processingOwner, "payments_service"),
      eq(merchants.merchantKey, attempt.paymentsMerchantKey),
      eq(merchants.merchantReference, attempt.paymentsMerchantReference),
    )).limit(1);
  if (!record || record.applicationId !== process.env.PAYMENTS_SERVICE_APPLICATION_ID?.trim().toLowerCase()) return null;
  const policy = routePolicy.safeParse(record.policy).data;
  if (!policy) return null;
  // Only pre-upgrade obligations can reference a policy without publication evidence.
  return { ...policy, expectedPublication: expectedPublication(record, record, policy) };
}
