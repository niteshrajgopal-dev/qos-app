# QOS-259 — Development route approval service

The separate private HTTP process is the QOS side of the hosted Payments Studio
approval flow ([Payments #107](https://github.com/niteshrajgopal-dev/payments-platform/pull/107)).
It is **not** part of the QOS API, checkout runtime, tenant portal or workers. It
has no route-switch endpoint and does not expose a provider or payment operation.
It uses the existing 0071 operator function; there is no new migration or grant.

## Boundary

1. Studio uses the separately assigned human role and passes the user's
   delegated access token for the QOS approval application.
2. QOS verifies its signature, tenant, exact audience, authorized Studio client,
   delegated `RouteApproval` scope, human object ID and expiry. Its protected
   configuration must map that object ID to exactly one individual PostgreSQL
   Entra login and the requested merchant route. No caller-provided login, tenant,
   database URL, administrator name or upstream URL is accepted.
3. A separate read-only Payments managed identity reads the approved route
   directory and the selected published Stripe AED-card binding. Verify the
   application, merchant, external reference, environment, account, binding
   version, revision, adopted Studio snapshot and grant. Revocation is independent
   of current Payments availability.
4. Exchange the incoming user assertion using the Azure SDK's
   `OnBehalfOfCredential` for
   `https://ossrdbms-aad.database.windows.net/.default`. Open a new TLS-verified
   connection to the Development database with that token and the mapped
   individual username. Check both PostgreSQL `session_user` and `current_user`
   before setting a tenant context. Do not use a service login, SET ROLE, shared
   runtime pool, password fallback or a user-supplied login. Close the connection
   after each transaction, including failure.
5. Preview and issue invoke the existing 0071 SQL function in the same transaction
   to check the exact immutable QOS source route under its advisory lock. Compare
   the stored merchant, account, binding version, sandbox policy and named active
   administrator to the reviewed publication. Approve uses the review's source
   UUID, version and request UUID; the SQL function enforces role, scope,
   self-approval rejection, idempotency and the 15-minute deadline.
6. Revocation calls the SQL function for the original source and request UUID,
   with the same scoped operator and configured administrator UUID. It does not
   require an active administrator or a fresh Payments publication. The reviewed
   source version in the request is echoed only as display context on revocation;
   the immutable source ID and original stored approval are the authority.
   A switch that already consumed the source cannot be undone by revoking an old
   approval. Independent QOS administrator confirmation remains mandatory.

The protected store configuration includes an operator-reviewed administrator
label for the configured active staff identity ID. During provisioning, verify
the label against the current staff identity; do not identify a person by a
display name alone. The SQL function checks that ID and membership on issue.
Do not change a mapping while an approval is outstanding. Use the restricted
CLI from QOS-258 for recovery if a Studio session or mapping is lost.

## Contract

Only `POST /v1/route-approvals` accepts an approval command. `GET /healthz`
reports process liveness only. The JSON request includes `action`, `targetOwner`,
`requestId`, `routeId`, `applicationId`, `merchantId`, `merchantReference`,
`providerAccountId`, `bindingVersion`, `revision` and `environment`. Approve
and revoke require the reviewed `sourceRouteId`, `routeVersion` and
`administratorId`. Browser-supplied extra fields are denied; the request UUID
is generated and retained by Studio, not regenerated for an ambiguous write.

HTTP 200 echoes the publication pin, request UUID, state, target, administrator
ID and label, source route and version. Approval also returns the original
expiration timestamp. 400 means malformed input, 401/403 unavailable
authorization, 409 stale/unavailable review, and 503 unconfirmed outcome.
Never retry automatically; reuse the same reviewed request ID if confirmation
was lost. Responses are not cached. Tokens, private errors and request bodies
are not logged.

## Build and guardrails

```sh
npm run build:route-approval-service
npm run start:route-approval-service
```

The process exits unless explicitly configured for Development. It must not
be started in an existing QOS app, worker, production or a public ingress.
No deployment workflow or image publication is configured in this change.

All settings must be supplied through the dedicated service's protected runtime
configuration after explicit approval, not committed to source. Leave the
enable flag unset until the activation gates below are passed.

| Setting | Purpose |
| --- | --- |
| `QOS_ENVIRONMENT` | Exactly `dev` |
| `QOS_ROUTE_APPROVAL_ENABLED` | Exactly `enabled` only after approval |
| `QOS_APPROVAL_ENTRA_TENANT_ID` | Explicit single Entra tenant ID |
| `QOS_APPROVAL_ENTRA_CLIENT_ID` | Dedicated QOS approval application client ID; v2 token audience |
| `QOS_APPROVAL_ENTRA_CLIENT_SECRET` | QOS-only secret reference, never in Studio |
| `QOS_APPROVAL_STUDIO_CLIENT_ID` | Authorized distinct hosted Studio web application client ID |
| `QOS_APPROVAL_PAYMENTS_READER_IDENTITY_ID` | Distinct user-assigned identity with only scoped Payments admin read access |
| `QOS_APPROVAL_PAYMENTS_ADMIN_CLIENT_ID` | Exact Payments admin service client ID |
| `QOS_APPROVAL_PAYMENTS_ADMIN_ORIGIN` | Fixed private HTTPS origin with no trailing slash or path |
| `QOS_APPROVAL_PAYMENTS_ENVIRONMENT` | Exact verified Development sandbox directory environment ID |
| `QOS_APPROVAL_STORE_SCOPES` | JSON array of reviewed route/application/merchant UUIDs, reference, QOS tenant/store UUIDs, administrator UUID and approved display label |
| `QOS_APPROVAL_OPERATORS` | JSON array of individually approved Entra object IDs, exact lower-case database login and permitted route UUIDs |

Each store-scope entry contains `routeId`, `applicationId`, `merchantId`,
`merchantReference`, `tenantId`, `storefrontId`, `administratorId` and
`administratorLabel`. Each operator entry contains `oid`, `login` and
`routeIds`. All IDs and labels must be reviewed independently, including the
authorization mapping in migration 0071. No default operator or store is
configured. The approval service verifies its own scope even if a compromised
Studio session submits a different route.

## Verification and remaining activation gates (do not enable yet)

- Synthetic signed JWT tests cover audience, authorized client, tenant, scope,
  app-only and expired assertions. Unit tests cover wrong merchant, stale
  publication, authentication mismatch, retries and independent revocation.
- A disposable PostgreSQL CI rehearsal uses a distinct password-authenticated
  login, exact 0069–0071 SQL, and only schema usage/command execute grants.
  It tests the real SESSION_USER boundary, unchanged route history,
  tenant denial, direct-table/switch denial and revocation after inactivity.
  This is not a live Entra test.
- Validate the real delegated token exchange and PostgreSQL login in an isolated
  approved environment. Microsoft documents the generic OBO credential and
  PostgreSQL Entra token login separately: [OBO credential](https://learn.microsoft.com/en-us/javascript/api/@azure/identity/onbehalfofcredential)
  and [PostgreSQL authentication](https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/how-to-configure-sign-in-azure-ad-authentication).
  The particular downstream consent, Entra authentication mode, token audience,
  PostgreSQL principal mapping and TLS trust have **not** been demonstrated by
  this implementation. Do not grant broad DB or admin roles to make a failure
  pass. If OBO is unsupported or the identity cannot be verified, keep disabled.
- Verify the private networking and exact managed-identity read scope for the
  Payments administration listener; do not grant publish, checkout, refund,
  or provider credential access.
- Cross-service publication checks are not a distributed transaction. The
  broker reads the exact publication before taking the QOS DB lock. The existing
  independent QOS administrator switch checks its immutable QOS route and
  provider readiness; it does not yet reverify the exact Payments publication
  version immediately before activation. Before enabling Studio approval, either
  implement and test that exact-pin switch guard or establish an explicitly
  approved publication freeze/coordination control. Rollback must remain
  available independently of current Payments readiness.
- Review the paired Studio PR's protocol and run signed-in negative and
  positive sandbox previews with a separately authorized individual operator
  and named administrator. Approval issuance and route switching remain
  separate authorization decisions. No registration, permission grant,
  shared database patch, deployment, route switch or payment test is included.

Withdrawal: remove the enable setting and stop the isolated service; remove
the dedicated identity assignments only under approved operations. Retain
approval records and the existing SQL recovery command. No changes to Quotes,
Azur, Grace Shop, or their payment settings are made by the code alone.
