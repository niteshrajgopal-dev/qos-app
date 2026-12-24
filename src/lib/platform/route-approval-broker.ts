import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";

const authority = "https://login.microsoftonline.com";
const uuid = z.string().regex(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const owner = z.enum(["legacy_qos", "payments_service"]);
const label = z.string().trim().min(1).max(128);
const login = z.email().max(63).refine(v => v === v.toLowerCase() && v !== "qos_app");
const pinShape = {
  routeId: uuid,
  applicationId: uuid,
  merchantId: uuid,
  merchantReference: label,
  providerAccountId: uuid,
  bindingVersion: positive,
  revision: positive,
  environment: label,
};
const operationShape = { ...pinShape, targetOwner: owner, requestId: uuid };
const reviewedShape = { ...operationShape, sourceRouteId: uuid, routeVersion: positive, administratorId: uuid };
const requestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), ...operationShape }),
  z.strictObject({ action: z.literal("approve"), ...reviewedShape }),
  z.strictObject({ action: z.literal("revoke"), ...reviewedShape }),
]);
export type ApprovalRequest = z.infer<typeof requestSchema>;
type Pin = z.infer<z.ZodObject<typeof pinShape>>;
type Scope = z.infer<typeof scopeSchema>;
const scopeSchema = z.strictObject({
  routeId: uuid, applicationId: uuid, merchantId: uuid, merchantReference: label,
  tenantId: uuid, storefrontId: uuid, administratorId: uuid, administratorLabel: label,
});
const operatorSchema = z.strictObject({ oid: uuid, login, routeIds: z.array(uuid).min(1).max(64) });

const settingsSchema = z.strictObject({
  environment: label,
  tenant: uuid,
  client: uuid,
  studioClient: uuid,
  paymentsReaderIdentity: uuid,
  paymentsAdminAudience: uuid,
  paymentsAdminOrigin: z.string().refine(v => {
    try { const u = new URL(v); return u.protocol === "https:" && u.origin === v && !u.hostname.endsWith("."); }
    catch { return false; }
  }),
  scopes: z.array(scopeSchema).min(1).max(64),
  operators: z.array(operatorSchema).min(1).max(64),
  oboSecret: z.string().min(1).max(16384),
});
export type ApprovalSettings = z.infer<typeof settingsSchema>;

function unique(values: readonly string[]) {
  return new Set(values).size === values.length;
}

export function readApprovalSettings(env: Readonly<Record<string, string | undefined>>): ApprovalSettings {
  if (env.QOS_ENVIRONMENT !== "dev" || env.QOS_ROUTE_APPROVAL_ENABLED !== "enabled" ||
      env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw Error("Route approval service is disabled.");
  try {
    const config = settingsSchema.parse({
      environment: env.QOS_APPROVAL_PAYMENTS_ENVIRONMENT,
      tenant: env.QOS_APPROVAL_ENTRA_TENANT_ID,
      client: env.QOS_APPROVAL_ENTRA_CLIENT_ID,
      studioClient: env.QOS_APPROVAL_STUDIO_CLIENT_ID,
      paymentsReaderIdentity: env.QOS_APPROVAL_PAYMENTS_READER_IDENTITY_ID,
      paymentsAdminAudience: env.QOS_APPROVAL_PAYMENTS_ADMIN_CLIENT_ID,
      paymentsAdminOrigin: env.QOS_APPROVAL_PAYMENTS_ADMIN_ORIGIN,
      scopes: JSON.parse(env.QOS_APPROVAL_STORE_SCOPES ?? ""),
      operators: JSON.parse(env.QOS_APPROVAL_OPERATORS ?? ""),
      oboSecret: env.QOS_APPROVAL_ENTRA_CLIENT_SECRET,
    });
    const scopes = config.scopes;
    const routeIds = new Set(scopes.map(s => s.routeId));
    if (!unique([config.client, config.studioClient, config.paymentsReaderIdentity, config.paymentsAdminAudience]) ||
        config.paymentsAdminOrigin === authority ||
        !unique(scopes.map(s => s.routeId)) ||
        !unique(scopes.map(s => s.applicationId + ":" + s.merchantId)) ||
        !unique(scopes.map(s => s.applicationId + ":" + s.merchantReference)) ||
        !unique(scopes.map(s => s.tenantId + ":" + s.storefrontId)) ||
        !unique(config.operators.map(o => o.oid)) || !unique(config.operators.map(o => o.login)) ||
        config.operators.some(o => !unique(o.routeIds) || o.routeIds.some(r => !routeIds.has(r))))
      throw Error();
    return config;
  } catch {
    // Zod issues/JSON errors can contain private configuration. Never reflect them.
    throw Error("Invalid route approval configuration.");
  }
}

export class ApprovalFailure extends Error {
  constructor(readonly status: 400 | 401 | 403 | 409 | 503) {
    super(status === 400 ? "Invalid approval request." :
      status === 401 ? "Authentication required." :
      status === 403 ? "Approval access unavailable." :
      status === 409 ? "Review the current payment route." :
      "Approval result unconfirmed. Retry only the original request.");
  }
}
const reject = (status: ApprovalFailure["status"]): never => { throw new ApprovalFailure(status); };

export type VerifiedOperator = { oid: string; expiresAt: number };
export function delegatedVerifier(settings: ApprovalSettings, keys?: JWTVerifyGetKey, now = Date.now) {
  const issuer = authority + "/" + settings.tenant + "/v2.0";
  const jwks = keys ?? createRemoteJWKSet(new URL(authority + "/" + settings.tenant + "/discovery/v2.0/keys"), {
    timeoutDuration: 5000,
  });
  return async (assertion: string): Promise<VerifiedOperator> => {
    try {
      const { payload } = await jwtVerify(assertion, jwks, {
        issuer, audience: settings.client, algorithms: ["RS256"],
        requiredClaims: ["exp", "iat", "sub", "tid", "oid", "azp", "scp", "ver"],
        currentDate: new Date(now()),
      });
      if (payload.aud !== settings.client || payload.tid !== settings.tenant ||
          payload.azp !== settings.studioClient || payload.ver !== "2.0" ||
          payload.idtyp === "app" || typeof payload.sub !== "string" || !payload.sub ||
          typeof payload.oid !== "string" || !uuid.safeParse(payload.oid).success ||
          typeof payload.iat !== "number" || payload.iat > Math.floor(now() / 1000) + 30 ||
          typeof payload.exp !== "number" || typeof payload.scp !== "string" ||
          !payload.scp.split(" ").includes("RouteApproval")) return reject(403);
      return { oid: payload.oid, expiresAt: payload.exp * 1000 };
    } catch {
      return reject(403);
    }
  };
}

const publicationSchema = z.object({
  route_id: uuid,
  application_id: uuid,
  merchant_id: uuid,
  revision: positive,
  studio_version: positive,
  registration: z.object({ provider: z.literal("stripe") }),
  published: z.object({ state: z.literal("published"), version: positive, account_id: uuid }),
  published_proposal: z.object({
    account_id: uuid,
    grant: z.object({
      currencies: z.tuple([z.literal("AED")]),
      methods: z.tuple([z.literal("card")]),
      operations: z.array(z.string()),
      capabilities: z.array(z.string()),
    }),
  }),
});
const directorySchema = z.object({
  environment: label, paynow: z.literal(false).optional(),
  routes: z.array(z.object({ route_id: uuid, reference: label })),
});

/** The read identity can only inspect explicitly approved sandbox routes. No write endpoint is used. */
export function publicationReader(settings: ApprovalSettings, token: () => Promise<string>, send = fetch) {
  async function read(path: string) {
    try {
      const response = await send(settings.paymentsAdminOrigin + "/v1/admin/" + path, {
        method: "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12000),
        headers: { authorization: "Bearer " + await token(), "x-studio-mode": "connected" },
      });
      if (response.status === 401 || response.status === 403 || response.status === 404) return reject(403);
      if (response.status !== 200 || response.headers.get("x-studio-mode") !== "connected") return reject(503);
      return await response.json() as unknown;
    } catch (error) {
      if (error instanceof ApprovalFailure) throw error;
      return reject(503);
    }
  }
  return async (pin: Pin): Promise<void> => {
    const directory = directorySchema.safeParse(await read("routes"));
    if (!directory.success || directory.data.environment !== settings.environment ||
        pin.environment !== settings.environment ||
        directory.data.routes.filter(r => r.route_id === pin.routeId && r.reference === pin.merchantReference).length !== 1 ||
        directory.data.routes.filter(r => r.route_id === pin.routeId).length !== 1) return reject(409);
    const route = publicationSchema.safeParse(await read("routes/" + pin.routeId));
    if (!route.success) return reject(409);
    const r = route.data;
    if (r.route_id !== pin.routeId || r.application_id !== pin.applicationId || r.merchant_id !== pin.merchantId ||
        r.revision !== pin.revision || r.published.version !== pin.bindingVersion ||
        r.studio_version !== pin.bindingVersion || r.published.account_id !== pin.providerAccountId ||
        r.published_proposal.account_id !== pin.providerAccountId ||
        !r.published_proposal.grant.capabilities.includes("hosted_redirect") ||
        !["initiate", "retrieve", "authenticate_callback", "reconcile"].every(op =>
          r.published_proposal.grant.operations.includes(op))) return reject(409);
  };
}

const snapshotSchema = z.object({
  tenantId: uuid, storefrontId: uuid, administratorId: uuid, sourceRouteId: uuid,
  routeVersion: positive, currentOwner: owner, targetOwner: owner,
  applicationId: uuid, merchantId: uuid, merchantReference: label,
  providerAccountId: uuid, bindingVersion: positive,
  policy: z.object({
    schemaVersion: z.literal(1), environment: z.literal("sandbox"), provider: z.literal("stripe"),
    currency: z.literal("AED"), card: z.literal(true), hostedCheckout: z.literal(true),
  }),
});
const previewSchema = snapshotSchema.extend({ state: z.literal("preview") });
const approvedSchema = snapshotSchema.extend({
  state: z.literal("approved"), approvalId: uuid, expiresAt: z.string().datetime({ offset: true }),
});
const revokedSchema = z.object({ state: z.literal("revoked"), approvalId: uuid, revokedAt: z.string().datetime({ offset: true }) });

export type ScopedApprovalTransaction = {
  sessionUser(): Promise<{ sessionUser: string; currentUser: string }>;
  setTenant(tenantId: string): Promise<void>;
  manage(input: {
    tenantId: string; storefrontId: string; administratorId: string;
    targetOwner: ApprovalRequest["targetOwner"]; action: ApprovalRequest["action"];
    sourceRouteId: string | null; requestId: string | null;
  }): Promise<unknown>;
};

export type BrokerDependencies = {
  verify(assertion: string): Promise<VerifiedOperator>;
  verifyPublication(pin: Pin): Promise<void>;
  asIndividual<T>(assertion: string, databaseLogin: string, run: (tx: ScopedApprovalTransaction) => Promise<T>): Promise<T>;
  now?: () => number;
};

function snapshotMatches(s: z.infer<typeof snapshotSchema>, scope: Scope, input: ApprovalRequest) {
  return s.tenantId === scope.tenantId && s.storefrontId === scope.storefrontId &&
    s.administratorId === scope.administratorId && s.applicationId === input.applicationId &&
    s.merchantId === input.merchantId && s.merchantReference === input.merchantReference &&
    s.providerAccountId === input.providerAccountId && s.bindingVersion === input.bindingVersion &&
    s.targetOwner === input.targetOwner && s.currentOwner !== input.targetOwner &&
    (input.action === "preview" || (s.sourceRouteId === input.sourceRouteId && s.routeVersion === input.routeVersion));
}

export function buildApprovalBroker(settings: ApprovalSettings, dependencies: BrokerDependencies) {
  const now = dependencies.now ?? Date.now;
  return async (authorization: string | undefined, body: unknown) => {
    try {
      const assertion = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization ?? "")?.[1];
      if (!assertion || assertion.length > 16384) return reject(401);
      const identity = await dependencies.verify(assertion);
      if (identity.expiresAt <= now()) return reject(403);
      const parsed = requestSchema.safeParse(body);
      if (!parsed.success) return reject(400);
      const input = parsed.data;
      const operator = settings.operators.find(o => o.oid === identity.oid);
      const scope = settings.scopes.find(s => s.routeId === input.routeId);
      if (!operator || !scope || !operator.routeIds.includes(scope.routeId) ||
          input.environment !== settings.environment || input.applicationId !== scope.applicationId ||
          input.merchantId !== scope.merchantId || input.merchantReference !== scope.merchantReference ||
          (input.action !== "preview" && input.administratorId !== scope.administratorId)) return reject(403);
      const pin = {
        routeId: input.routeId, applicationId: input.applicationId, merchantId: input.merchantId,
        merchantReference: input.merchantReference, providerAccountId: input.providerAccountId,
        bindingVersion: input.bindingVersion, revision: input.revision, environment: input.environment,
      };
      // Revocation is a safety action. Do not depend on current Payments readiness.
      if (input.action !== "revoke") await dependencies.verifyPublication(pin);
      return await dependencies.asIndividual(assertion, operator.login, async tx => {
        const actual = await tx.sessionUser();
        if (actual.sessionUser !== operator.login || actual.currentUser !== operator.login ||
            identity.expiresAt <= now()) return reject(403);
        await tx.setTenant(scope.tenantId);
        const base = {
          tenantId: scope.tenantId, storefrontId: scope.storefrontId,
          administratorId: scope.administratorId, targetOwner: input.targetOwner,
        };
        const common = { ...pin, requestId: input.requestId, targetOwner: input.targetOwner,
          administratorId: scope.administratorId, administrator: scope.administratorLabel };
        if (input.action === "revoke") {
          // The SQL command checks the actual immutable source, actor, scope and request UUID.
          // routeVersion here is the Studio's reviewed display value, not authorization.
          const result = revokedSchema.safeParse(await tx.manage({ ...base, action: "revoke",
            sourceRouteId: input.sourceRouteId, requestId: input.requestId }));
          if (!result.success || result.data.approvalId !== input.requestId) return reject(409);
          return { ...common, state: "revoked", sourceRouteId: input.sourceRouteId, routeVersion: input.routeVersion };
        }
        // Preview and issue share the same transaction and advisory lock in 0071.
        const preview = previewSchema.safeParse(await tx.manage({ ...base, action: "preview",
          sourceRouteId: null, requestId: null }));
        if (!preview.success || !snapshotMatches(preview.data, scope, input)) return reject(409);
        if (input.action === "preview") return { ...common, state: "preview",
          sourceRouteId: preview.data.sourceRouteId, routeVersion: preview.data.routeVersion };
        if (identity.expiresAt <= now()) return reject(403);
        const issued = approvedSchema.safeParse(await tx.manage({ ...base, action: "approve",
          sourceRouteId: input.sourceRouteId, requestId: input.requestId }));
        const expiry = issued.success ? Date.parse(issued.data.expiresAt) : NaN;
        if (!issued.success || !snapshotMatches(issued.data, scope, input) ||
            issued.data.approvalId !== input.requestId || !Number.isFinite(expiry) ||
            expiry <= now() || expiry > now() + 900000) return reject(409);
        return { ...common, state: "approved", sourceRouteId: issued.data.sourceRouteId,
          routeVersion: issued.data.routeVersion, expiresAt: new Date(expiry).toISOString() };
      });
    } catch (error) {
      if (error instanceof ApprovalFailure) throw error;
      return reject(503);
    }
  };
}
