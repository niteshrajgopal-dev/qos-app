import { checkPublication } from "@/lib/payments-service/client";
import { expectedPublication, publicationEvidence } from "@/lib/payments-service/publication";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { DbClient } from "@/db/client";
import {
  storefrontPaymentMerchants as merchants, storefrontPaymentRoutes as routes, storefronts, tenants,
} from "@/db/schema";
import { withStripeSessionPlaceholder } from "@/lib/checkout/legacy-redirect";
import type { EnvSource } from "@/lib/env";
import {
  PAYMENTS_MERCHANT_KEYS, PAYMENTS_MERCHANT_MAPPINGS, readPaymentsServiceApiConfig, type PaymentsMerchantKey,
} from "@/lib/payments-service/config";
import { setTenantContext, type DbTransaction } from "@/lib/tenant/context";
import { resolveOperatorPaymentBinding } from "./operator-binding";
import { boundBranches, lockRouting, readRoute, registeredReturnHost, routePolicy } from "./routing";

// Only the one-time importer knows the development identities. In particular,
// loc_hbz-stadium_a02d8b1b is not an additional location in Quotes.
const pilots = {
  quotes: { host: "quotes.dev.qosapp.com", branches: {
    loc_quotes_al_ain_zoo: "al-ain-zoo", loc_quotes_hbz: "hbz-stadium", loc_quotes_hct: "hct-academic-city",
  } },
  azur: { host: "azur.dev.qosapp.com", branches: { "loc_al-warqaa_a8e66638": "al-warqaa" } },
} as const;

const evidence = z.strictObject({
  merchantId: z.uuid(), merchantReference: z.string().trim().min(1).max(128),
  providerAccountId: z.uuid(), bindingVersion: z.number().int().positive(),
  state: z.literal("published"), mode: z.literal("sandbox"), provider: z.literal("stripe"),
  returnUrl: z.string(), cancelUrl: z.string(),
  bindingId: z.uuid(), destinationId: z.uuid(), inboxUrl: z.string(),
  operations: z.array(z.string()), currencies: z.array(z.string()), methods: z.array(z.string()),
  capabilities: z.array(z.string()),
});

const requestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("adopt"), applicationId: z.uuid(), quotes: evidence, azur: evidence,
  }),
  z.strictObject({
    action: z.literal("switch"), store: z.enum(["quotes", "azur"]), owner: z.enum(["legacy_qos", "payments_service"]),
  }),
]);

type Request = z.infer<typeof requestSchema>;
type Approval = { digest: string; actor: string };
type RouteInput = Omit<typeof routes.$inferInsert, "publishedBy">;
type Plan = {
  merchant: typeof merchants.$inferInsert;
  insertMerchant: boolean;
  insertRoute: RouteInput | null;
  current: number;
  requestedOwner: RouteInput["processingOwner"];
  currentOwner: RouteInput["processingOwner"] | null;
  issues: string[];
  branches: string[];
};

export function comparePilotBranches(key: PaymentsMerchantKey, bound: Awaited<ReturnType<typeof boundBranches>>) {
  const expected: Record<string, string> = pilots[key].branches;
  const issues: string[] = [];
  for (const [id, slug] of Object.entries(expected)) {
    const byId = bound.filter(row => row.publicId === id);
    if (!byId.length) issues.push("missing " + id);
    if (byId.length > 1 || bound.filter(row => row.slug === slug).length > 1) issues.push("duplicate " + id);
    if (byId.some(row => row.slug !== slug || row.status !== "active")) issues.push("inactive or mismatched " + id);
  }
  for (const row of bound) {
    if (!Object.hasOwn(expected, row.publicId)) issues.push("extra " + row.publicId);
  }
  return issues;
}

async function planStore(
  tx: DbTransaction, request: Request, key: PaymentsMerchantKey, env: EnvSource, apply: boolean,
): Promise<Plan> {
  const mapping = PAYMENTS_MERCHANT_MAPPINGS[key];
  const [resolved] = await tx.execute<{ id: string | null }>(
    sql`select qos.resolve_tenant_id_by_public_id(${mapping.tenantPublicId}) as id`,
  );
  if (!resolved?.id) throw new Error(key + " active tenant not found");
  const tenantId = resolved.id;
  await setTenantContext(tx, tenantId);
  const [store] = await tx.select({ id: storefronts.id, status: storefronts.status, currency: tenants.baseCurrency })
    .from(storefronts).innerJoin(tenants, eq(tenants.id, storefronts.tenantId))
    .where(and(eq(storefronts.tenantId, tenantId), eq(storefronts.publicId, mapping.storefrontPublicId)));
  if (!store) throw new Error(key + " storefront not found");
  const storefrontId = store.id;
  if (apply) await lockRouting(tx, storefrontId, true);
  const bound = await boundBranches(tx, tenantId, storefrontId);
  const branches = bound.map(b => b.publicId);
  const issues = comparePilotBranches(key, bound);
  if (store.status !== "active" || store.currency !== "AED") issues.push("inactive store or unsupported currency");
  const prior = await readRoute(tx, tenantId, storefrontId);
  const current = prior?.route?.routeVersion ?? 0;
  const currentOwner = prior?.route?.processingOwner ?? null;
  const base = { tenantId, storefrontId, routeVersion: current + 1 };
  const origin = "https://" + pilots[key].host;
  const urls = { returnUrl: origin + "/checkout/success", cancelUrl: origin + "/checkout/cancelled" };
  if (!await registeredReturnHost(tx, tenantId, storefrontId, urls)) issues.push("unregistered return host");

  if (request.action === "switch") {
    if (!prior?.route) throw new Error("Adopt the store before switching its owner");
    const { providerAccountId, bindingVersion, policy } = prior.route;
    const parsed = routePolicy.safeParse(policy).data;
    if (!parsed || parsed.returnUrl !== urls.returnUrl || parsed.cancelUrl !== urls.cancelUrl ||
        !isDeepStrictEqual([...parsed.locationPublicIds].sort(), [...branches].sort())) issues.push("stored route drift");
    if (request.owner === "payments_service") {
      const api = readPaymentsServiceApiConfig(env);
      if (!parsed?.publication) issues.push("missing publication evidence");
      if (prior.merchant.applicationId !== api.applicationId ||
          !api.allowedRedirectHosts.includes("checkout.stripe.com")) issues.push("service identity or redirect drift");
    }
    return {
      merchant: prior.merchant, insertMerchant: false, current, currentOwner, requestedOwner: request.owner,
      branches, issues, insertRoute: request.owner === currentOwner ? null :
        { ...base, processingOwner: request.owner, providerAccountId, bindingVersion, policy },
    };
  }

  const input = request[key];
  const { operator } = resolveOperatorPaymentBinding(mapping, env);
  const merchant = {
    tenantId, storefrontId, applicationId: request.applicationId, merchantKey: key,
    merchantId: input.merchantId, merchantReference: input.merchantReference,
  };
  if (prior && !isDeepStrictEqual(merchant, prior.merchant)) issues.push("merchant identity changed");
  if (!operator.configurationComplete || operator.merchantId !== input.merchantId ||
      operator.merchantReference !== input.merchantReference) issues.push("environment merchant mismatch");
  if (operator.processingOwner !== "payments_service") issues.push("unexpected ownership change");
  if (input.returnUrl !== urls.returnUrl || input.cancelUrl !== urls.cancelUrl ||
      operator.returnUrl !== urls.returnUrl || operator.cancelUrl !== urls.cancelUrl ||
      !isDeepStrictEqual(operator.redirectAllowlist, ["checkout.stripe.com"])) issues.push("redirect change");
  if (mapping.legacyRedirect === "server_checkout_urls" &&
      (env.STRIPE_CHECKOUT_SUCCESS_URL !== withStripeSessionPlaceholder(urls.returnUrl) ||
       env.STRIPE_CHECKOUT_CANCEL_URL !== urls.cancelUrl)) issues.push("legacy redirect change");
  const { bindingId, destinationId, inboxUrl, operations, currencies, methods, capabilities } = input;
  const publication = publicationEvidence.safeParse({
    bindingId, destinationId, inboxUrl, operations, currencies, methods, capabilities,
  }).data;
  if (!publication) issues.push("unsupported binding grants or destinations");
  // Preserve historical keys. A different reference on an existing service
  // attempt needs investigation, never an automatic reassignment.
  const [history] = await tx.execute<{ mismatch: boolean }>(sql`
    select exists (
      select 1 from qos.storefront_checkout_payment_attempts a
      join qos.storefront_customer_baskets b on b.tenant_id = a.tenant_id and b.id = a.basket_id
      where a.tenant_id = ${tenantId} and a.processing_owner = 'payments_service'
        and ((b.storefront_id = ${storefrontId} and
              (a.payments_merchant_key <> ${key} or a.payments_merchant_reference <> ${input.merchantReference}))
             or (a.payments_merchant_key = ${key} and b.storefront_id <> ${storefrontId}))
    ) as mismatch`);
  if (history.mismatch) issues.push("historical merchant mismatch");
  const original = routePolicy.parse({
    schemaVersion: 1, environment: "sandbox", provider: "stripe", currency: "AED",
    locationPublicIds: Object.keys(pilots[key].branches).sort(), ...urls,
    redirectAllowlist: ["checkout.stripe.com"], card: true, hostedCheckout: true, refunds: true, partialRefunds: true,
  });
  const policy = { ...original, publication };
  // Upgrade only an identical legacy policy. Never replace reviewed evidence in place.
  const upgrade = !!prior?.route && isDeepStrictEqual(original, prior.route.policy);
  if (prior && (!prior.route || (!upgrade && !isDeepStrictEqual(policy, prior.route.policy)) ||
      prior.route.providerAccountId !== input.providerAccountId || prior.route.bindingVersion !== input.bindingVersion)) {
    issues.push("existing account, binding version or policy differs");
  }
  const requestedOwner = currentOwner ?? "payments_service";
  return {
    merchant, insertMerchant: !prior, current, currentOwner, requestedOwner, branches, issues,
    insertRoute: prior && !upgrade ? null : {
      ...base, processingOwner: requestedOwner, policy,
      providerAccountId: input.providerAccountId, bindingVersion: input.bindingVersion,
    },
  };
}

/** Preview by default. A reviewed digest is rechecked inside the write transaction. */
export async function migratePilotRoutes(
  db: DbClient, raw: unknown, env: EnvSource = process.env, approval?: Approval,
) {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) throw new Error("Invalid sandbox routing input");
  const request = parsed.data;
  if (request.action === "adopt" && (request.applicationId !== readPaymentsServiceApiConfig(env).applicationId ||
      request.quotes.bindingId === request.azur.bindingId ||
      request.quotes.destinationId !== request.azur.destinationId ||
      request.quotes.inboxUrl !== request.azur.inboxUrl ||
      request.quotes.merchantId === request.azur.merchantId ||
      request.quotes.merchantReference === request.azur.merchantReference)) {
    throw new Error("Pilot application or merchant identity conflict");
  }
  if (approval && (!/^[a-f0-9]{64}$/.test(approval.digest) || !approval.actor.trim() || approval.actor.length > 128)) {
    throw new Error("A reviewed digest and actor are required");
  }
  const keys = request.action === "adopt" ? PAYMENTS_MERCHANT_KEYS : [request.store];
  const run = (approval?: Approval) => db.transaction(async tx => {
    const plans: Plan[] = [];
    for (const key of keys) plans.push(await planStore(tx, request, key, env, !!approval));
    const ready = plans.every(plan => !plan.issues.length);
    const changes = plans.filter(plan => plan.insertRoute);
    const digest = createHash("sha256").update(JSON.stringify({ request, plans })).digest("hex");
    if (approval) {
      if (!ready || (changes.length && digest !== approval.digest)) throw new Error("Blocked or stale routing preview");
      for (const plan of changes) {
        await setTenantContext(tx, plan.merchant.tenantId);
        if (plan.insertMerchant) await tx.insert(merchants).values(plan.merchant);
        await tx.insert(routes).values({ ...plan.insertRoute!, publishedBy: approval.actor.trim() });
      }
    }
    const result = {
      ready, digest: ready ? digest : null,
      counts: { stores: plans.length, branches: plans.reduce((n, plan) => n + plan.branches.length, 0),
        proposed: changes.length, written: approval ? changes.length : 0 },
      stores: plans.map(plan => ({
        key: plan.merchant.merchantKey, branches: plan.branches, currentVersion: plan.current,
        currentOwner: plan.currentOwner, requestedOwner: plan.requestedOwner, issues: plan.issues,
      })),
    };
    return { result, changes };
  }, { isolationLevel: "serializable", accessMode: approval ? "read write" : "read only" });

  // Preflight outside the write transaction. The digest covers the full immutable
  // evidence and is recomputed while holding the route locks before any insert.
  const { result, changes } = await run();
  if (!approval) return result;
  if (!result.ready || (changes.length && result.digest !== approval.digest)) {
    throw new Error("Blocked or stale routing preview");
  }
  for (const { insertRoute: route, merchant } of changes) {
    if (route?.processingOwner !== "payments_service") continue;
    const expected = expectedPublication(merchant, route, routePolicy.parse(route.policy));
    if (!expected || !await checkPublication(readPaymentsServiceApiConfig(env), merchant.merchantReference, expected)) {
      throw new Error("Blocked by Payments publication comparison");
    }
  }
  if (!changes.length) return result;
  return (await run(approval)).result;
}
