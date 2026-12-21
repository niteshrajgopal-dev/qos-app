import { randomUUID } from "node:crypto";
import { generateKeyPair, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";

import {
  ApprovalFailure, buildApprovalBroker, delegatedVerifier, publicationReader, readApprovalSettings,
  type ApprovalSettings, type ApprovalRequest, type BrokerDependencies, type ScopedApprovalTransaction,
} from "./route-approval-broker";

const id = randomUUID;
const clock = Date.now();
const assertion = "header.payload.signature";
const authorization = "Bearer " + assertion;
function fixture() {
  const routes = Array.from({ length: 2 }, (_, i) => ({
    routeId: id(), applicationId: id(), merchantId: id(), merchantReference: "fixture-" + i,
    tenantId: id(), storefrontId: id(), administratorId: id(), administratorLabel: "Administrator " + i,
  }));
  const operator = { oid: id(), login: "operator@example.invalid", routeIds: [routes[0].routeId] };
  const settings: ApprovalSettings = {
    environment: "development-fixture", tenant: id(), client: id(), studioClient: id(),
    paymentsReaderIdentity: id(), paymentsAdminAudience: id(),
    paymentsAdminOrigin: "https://payments-admin.example.invalid",
    scopes: routes, operators: [operator], oboSecret: "synthetic-fixture",
  };
  const scope = routes[0];
  const input = {
    action: "preview" as const, routeId: scope.routeId, applicationId: scope.applicationId,
    merchantId: scope.merchantId, merchantReference: scope.merchantReference, providerAccountId: id(),
    bindingVersion: 2, revision: 4, environment: settings.environment,
    targetOwner: "legacy_qos" as const, requestId: id(),
  };
  const snapshot = {
    tenantId: scope.tenantId, storefrontId: scope.storefrontId, administratorId: scope.administratorId,
    applicationId: scope.applicationId, merchantId: scope.merchantId, merchantReference: scope.merchantReference,
    sourceRouteId: id(), routeVersion: 5, currentOwner: "payments_service", targetOwner: input.targetOwner,
    providerAccountId: input.providerAccountId, bindingVersion: input.bindingVersion, policy: {
      schemaVersion: 1, environment: "sandbox", provider: "stripe", currency: "AED", card: true, hostedCheckout: true,
    },
  };
  const expiresAt = new Date(clock + 600000).toISOString();
  const review = { ...input, action: "approve" as const, sourceRouteId: snapshot.sourceRouteId,
    administratorId: scope.administratorId, routeVersion: snapshot.routeVersion };
  const manage = vi.fn<ScopedApprovalTransaction["manage"]>(async value => {
    if (value.action === "preview") return { ...snapshot, state: "preview" };
    if (value.action === "revoke") return { state: "revoked", approvalId: value.requestId, revokedAt: expiresAt };
    return { ...snapshot, state: "approved", approvalId: value.requestId, expiresAt };
  });
  const tx: ScopedApprovalTransaction = {
    sessionUser: vi.fn(async () => ({ sessionUser: operator.login, currentUser: operator.login })),
    setTenant: vi.fn(async () => {}),
    manage,
  };
  const verify = vi.fn(async () => ({ oid: operator.oid, expiresAt: clock + 150000 }));
  const verifyPublication = vi.fn(async () => {});
  const asIndividual = vi.fn((received: string, actualLogin: string) => {
    expect(received).toBe(assertion);
    expect(actualLogin).toBe(operator.login);
  });
  const dependencies: BrokerDependencies = {
    verify, verifyPublication, now: () => clock,
    asIndividual: async (received, actualLogin, run) => {
      asIndividual(received, actualLogin);
      return run(tx);
    },
  };
  return { routes, operator, settings, scope, input, review, snapshot, expiresAt, tx, manage,
    verify, verifyPublication, asIndividual, dependencies, broker: buildApprovalBroker(settings, dependencies) };
}

describe("development broker settings", () => {
  it("requires explicit Development opt-in and rejects overlapping identities, unknown or duplicate scopes", () => {
    const f = fixture();
    function env() { return {
      QOS_ENVIRONMENT: "dev", QOS_ROUTE_APPROVAL_ENABLED: "enabled",
      QOS_APPROVAL_PAYMENTS_ENVIRONMENT: f.settings.environment,
      QOS_APPROVAL_ENTRA_TENANT_ID: f.settings.tenant, QOS_APPROVAL_ENTRA_CLIENT_ID: f.settings.client,
      QOS_APPROVAL_STUDIO_CLIENT_ID: f.settings.studioClient,
      QOS_APPROVAL_PAYMENTS_READER_IDENTITY_ID: f.settings.paymentsReaderIdentity,
      QOS_APPROVAL_PAYMENTS_ADMIN_CLIENT_ID: f.settings.paymentsAdminAudience,
      QOS_APPROVAL_PAYMENTS_ADMIN_ORIGIN: f.settings.paymentsAdminOrigin,
      QOS_APPROVAL_STORE_SCOPES: JSON.stringify(f.routes), QOS_APPROVAL_OPERATORS: JSON.stringify([f.operator]),
      QOS_APPROVAL_ENTRA_CLIENT_SECRET: f.settings.oboSecret,
    }; }
    expect(readApprovalSettings(env())).toEqual(f.settings);
    for (const patch of [
      { QOS_ENVIRONMENT: "prod" }, { QOS_ROUTE_APPROVAL_ENABLED: undefined },
      { NODE_TLS_REJECT_UNAUTHORIZED: "0" }, { QOS_APPROVAL_STUDIO_CLIENT_ID: f.settings.client },
      { QOS_APPROVAL_PAYMENTS_ADMIN_ORIGIN: "http://example.invalid" },
      { QOS_APPROVAL_PAYMENTS_ADMIN_ORIGIN: f.settings.paymentsAdminOrigin + "/path" },
      { QOS_APPROVAL_STORE_SCOPES: JSON.stringify([f.routes[0], f.routes[0]]) },
      { QOS_APPROVAL_OPERATORS: JSON.stringify([{ ...f.operator, routeIds: [id()] }]) },
      { QOS_APPROVAL_OPERATORS: JSON.stringify([{ ...f.operator, login: "qos_app" }]) },
      { QOS_APPROVAL_ENTRA_CLIENT_SECRET: "" },
    ]) expect(() => readApprovalSettings({ ...env(), ...patch })).toThrow();
  });
});

describe("delegated Entra identity", () => {
  it("accepts the assigned tenant, client, audience and human scope, not ID tokens or app-only assertions", async () => {
    const f = fixture();
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const verifier = delegatedVerifier(f.settings, async () => publicKey, () => clock);
    const base = { iss: "https://login.microsoftonline.com/" + f.settings.tenant + "/v2.0",
      aud: f.settings.client, tid: f.settings.tenant, azp: f.settings.studioClient,
      oid: f.operator.oid, sub: "human-subject", ver: "2.0", scp: "RouteApproval",
      iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 600 };
    const token = (patch = {}, key = privateKey) => new SignJWT({ ...base, ...patch })
      .setProtectedHeader({ alg: "RS256" }).sign(key);
    expect(await verifier(await token())).toEqual({ oid: f.operator.oid, expiresAt: base.exp * 1000 });
    const { privateKey: wrongKey } = await generateKeyPair("RS256");
    for (const patch of [
      { aud: [f.settings.client, id()] }, { aud: f.settings.studioClient }, { tid: id() },
      { iss: "https://login.microsoftonline.com/common/v2.0" }, { azp: id() }, { scp: "Other" },
      { scp: undefined, roles: ["RouteApproval"] }, { oid: undefined }, { sub: undefined },
      { idtyp: "app" }, { exp: base.iat - 1 }, { iat: base.iat + 120 }, { ver: "1.0" },
    ]) await expect(verifier(await token(patch))).rejects.toMatchObject({ status: 403 });
    await expect(verifier(await token({}, wrongKey))).rejects.toMatchObject({ status: 403 });
  });
});

describe("Payments publication read boundary", () => {
  it("uses only a fixed read identity and matching adopted AED Stripe merchant pin", async () => {
    const f = fixture();
    let state: Record<string, unknown> = {
      route_id: f.input.routeId, application_id: f.input.applicationId, merchant_id: f.input.merchantId,
      revision: f.input.revision, studio_version: f.input.bindingVersion, registration: { provider: "stripe" },
      published: { state: "published", version: f.input.bindingVersion, account_id: f.input.providerAccountId },
      published_proposal: { account_id: f.input.providerAccountId, grant: {
        currencies: ["AED"], methods: ["card"], capabilities: ["hosted_redirect"],
        operations: ["initiate", "retrieve", "authenticate_callback", "reconcile"],
      } },
    };
    let mode = "connected", environment = f.settings.environment;
    const send: typeof fetch = vi.fn(async (raw, init) => {
      const url = new URL(String(raw));
      expect(url.origin).toBe(f.settings.paymentsAdminOrigin);
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer read-fixture");
      expect(new Headers(init?.headers).get("x-studio-mode")).toBe("connected");
      return Response.json(url.pathname.endsWith("/routes") ?
        { environment, routes: [{ route_id: f.input.routeId, reference: f.input.merchantReference }] } : state,
      { headers: { "x-studio-mode": mode } });
    });
    const verify = publicationReader(f.settings, async () => "read-fixture", send);
    await expect(verify(f.input)).resolves.toBeUndefined();
    const initial = state;
    for (const patch of [
      { application_id: id() }, { merchant_id: id() }, { revision: 99 }, { studio_version: 3 },
      { published: null }, { registration: { provider: "paynow" } }, { published_proposal: null },
    ]) {
      state = { ...initial, ...patch };
      await expect(verify(f.input)).rejects.toMatchObject({ status: 409 });
    }
    state = initial;
    environment = "different";
    await expect(verify(f.input)).rejects.toMatchObject({ status: 409 });
    environment = f.settings.environment;
    mode = "onboarding";
    await expect(verify(f.input)).rejects.toMatchObject({ status: 503 });
  });
});

describe("approval workflow", () => {
  it("previews with a server-mapped administrator and uses the original review, scope and expiry", async () => {
    const f = fixture();
    const preview = await f.broker(authorization, f.input);
    expect(preview).toMatchObject({ state: "preview", administrator: f.scope.administratorLabel,
      administratorId: f.scope.administratorId, sourceRouteId: f.snapshot.sourceRouteId, routeVersion: 5 });
    expect(f.manage).toHaveBeenCalledExactlyOnceWith({ tenantId: f.scope.tenantId, storefrontId: f.scope.storefrontId,
      administratorId: f.scope.administratorId, targetOwner: f.input.targetOwner, action: "preview",
      sourceRouteId: null, requestId: null });
    const result = await f.broker(authorization, f.review);
    expect(result).toMatchObject({ state: "approved", requestId: f.input.requestId, expiresAt: f.expiresAt });
    expect(await f.broker(authorization, f.review)).toEqual(result);
    expect(f.manage.mock.calls.map(([v]) => v.action)).toEqual(["preview", "preview", "approve", "preview", "approve"]);
    expect(f.tx.setTenant).toHaveBeenCalledWith(f.scope.tenantId);
    expect(JSON.stringify(result)).not.toContain(assertion);
    expect(JSON.stringify(result)).not.toContain(f.settings.oboSecret);
  });

  it("denies unauthorized identity, wrong scope, extra input and expired session before a database connection", async () => {
    const f = fixture();
    await expect(f.broker(undefined, f.input)).rejects.toMatchObject({ status: 401 });
    for (const patch of [
      { merchantId: f.routes[1].merchantId }, { applicationId: f.routes[1].applicationId },
      { routeId: f.routes[1].routeId }, { merchantReference: "different" }, { environment: "live" },
    ]) await expect(f.broker(authorization, { ...f.input, ...patch })).rejects.toMatchObject({ status: 403 });
    await expect(f.broker(authorization, { ...f.input, login: f.operator.login })).rejects.toMatchObject({ status: 400 });
    await expect(f.broker(authorization, { ...f.review, administratorId: id() })).rejects.toMatchObject({ status: 403 });
    f.verify.mockResolvedValueOnce({ oid: id(), expiresAt: clock + 60000 });
    await expect(f.broker(authorization, f.input)).rejects.toMatchObject({ status: 403 });
    f.verify.mockResolvedValueOnce({ oid: f.operator.oid, expiresAt: clock - 1 });
    await expect(f.broker(authorization, f.input)).rejects.toMatchObject({ status: 403 });
    expect(f.asIndividual).not.toHaveBeenCalled();
    expect(f.verifyPublication).not.toHaveBeenCalled();
  });

  it("will not issue on stale publication, stale QOS route or impersonated database session", async () => {
    const f = fixture();
    f.verifyPublication.mockRejectedValueOnce(new ApprovalFailure(409));
    await expect(f.broker(authorization, f.review)).rejects.toMatchObject({ status: 409 });
    expect(f.asIndividual).not.toHaveBeenCalled();
    vi.mocked(f.tx.sessionUser).mockResolvedValueOnce({ sessionUser: "qos_app", currentUser: f.operator.login });
    await expect(f.broker(authorization, f.review)).rejects.toMatchObject({ status: 403 });
    vi.mocked(f.tx.sessionUser).mockResolvedValueOnce({ sessionUser: f.operator.login, currentUser: "different" });
    await expect(f.broker(authorization, f.review)).rejects.toMatchObject({ status: 403 });
    expect(f.manage).not.toHaveBeenCalled();
    for (const patch of [{ sourceRouteId: id() }, { routeVersion: 6 }, { providerAccountId: id() }, { bindingVersion: 3 }])
      await expect(f.broker(authorization, { ...f.review, ...patch })).rejects.toMatchObject({ status: 409 });
    expect(f.manage.mock.calls.every(([r]) => r.action === "preview")).toBe(true);
  });

  it("revokes only through the individual command, even if current Payments readiness is unavailable", async () => {
    const f = fixture();
    f.verifyPublication.mockRejectedValue(new ApprovalFailure(503));
    const revoke: ApprovalRequest = { ...f.review, action: "revoke" };
    const result = await f.broker(authorization, revoke);
    expect(result).toMatchObject({ state: "revoked", sourceRouteId: f.snapshot.sourceRouteId,
      routeVersion: 5, requestId: f.input.requestId });
    expect(f.verifyPublication).not.toHaveBeenCalled();
    expect(f.manage).toHaveBeenCalledExactlyOnceWith({ tenantId: f.scope.tenantId,
      storefrontId: f.scope.storefrontId, administratorId: f.scope.administratorId,
      targetOwner: f.input.targetOwner, action: "revoke", sourceRouteId: f.snapshot.sourceRouteId, requestId: f.input.requestId });
  });

  it("treats database denial, bad expiry and unknown outcome as unconfirmed without leaking errors", async () => {
    const f = fixture();
    f.manage.mockResolvedValueOnce(null);
    await expect(f.broker(authorization, f.review)).rejects.toMatchObject({ status: 409 });
    f.manage.mockResolvedValueOnce({ ...f.snapshot, state: "preview" })
      .mockResolvedValueOnce({ ...f.snapshot, state: "approved", approvalId: f.input.requestId,
        expiresAt: new Date(clock + 900001).toISOString() });
    await expect(f.broker(authorization, f.review)).rejects.toMatchObject({ status: 409 });
    f.manage.mockRejectedValueOnce(Error("synthetic private driver error"));
    await expect(f.broker(authorization, f.review)).rejects.toMatchObject({ status: 503,
      message: "Approval result unconfirmed. Retry only the original request." });
  });
});
