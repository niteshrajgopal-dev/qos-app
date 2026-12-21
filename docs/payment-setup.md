# Storefront payment setup

This walkthrough uses disposable Quotes and Azur Café records. It covers an administrator's design draft and a rehearsal of a change to the processor for new orders. The editor supports saving a draft and publishing a reviewed checkout design. All examples use sandbox AED card checkout. The walkthrough simulates both switches in memory without deploying, charging or contacting a provider.

## Run the fixtures

Use Node 22 and the existing project dependencies. Run `npm run build` and start the local portal with `npm run start -- --hostname 127.0.0.1`. In a second terminal at the repository root run the following with Playwright and Chromium installed separately.

```sh
QOS_TEST_ORIGIN=http://127.0.0.1:3000 \
PLAYWRIGHT_MODULE_PATH=/absolute/path/to/playwright-core/index.mjs \
CHROMIUM_PATH=/absolute/path/to/chromium \
QOS_TEST_SHOTS=/tmp/qos-payment-setup \
node scripts/verify-payment-setup.mjs
```

The script accepts loopback only, blocks external requests and intercepts the staff and tenant APIs. It uses the version 1 store fixtures and overlays the authorized locations from [the QOS routing adoption](payment-route-adoption.md). The accounts, revisions, employee and example amount are test data. Browser results cover the built UI. Separate route tests exercise the real database and permission checks.

For database checks point both `DATABASE_URL` and `TEST_DATABASE_URL` at the **same dedicated disposable PostgreSQL database**. The integration harness resets its schema. Never point the harness at a shared environment.

```sh
npm test -- src/lib/payments-settings src/components/portal/payment-setup src/components/portal/payment-readiness src/lib/payments-service/payments-pilot.test.ts
```

## Walk through each storefront

1. Open **Storefronts → Payment setup** in the selected tenant. The local runner enters at `/tenants/{tenantId}/settings/payments`. Confirm the store and domain before editing. Quotes offers Al Ain Zoo, HBZ and HCT. Azur offers Al Warqaa. An extra bound Azur location is deliberately outside the payment scope.
2. In **Checkout design**, use Tab to reach the payment button copy and confirmation title. Try “Pay at Quotes” or “Pay at Azur Café” and “Receipt confirmed”. Use the preview buttons with Space. Check the colour contrast, corners and fixed sandbox disclosure. The amount is illustrative. Editing English removes the superseded translation for that entry until new copy is approved.
3. Select **Save design draft**. Confirm the draft revision, author and UTC time. The storefront keeps the current published version. The check branch selects a location for validation. The design applies across the storefront.
4. Select **Check sandbox setup**. Review the proposed public design version. This validates the saved or edited design against the QOS copy of the published binding. Account, application, service and signing details stay out of the public manifest. QOS can check its local signing configuration and registered redirect. This does not verify a live token, delivery, wallet or provider.
5. In **Route & readiness**, check the recorded Payments binding, card availability, application ID and signed inbox. Try an unrelated host or an extra query parameter. The server rejects these. **Restore approved URLs** keeps design edits. URL proposals are temporary and cannot be saved as design overrides.
6. Select **Preview rollback**. The result shows the current processor and proposed legacy QOS processor for new orders in this store. A missing legacy configuration produces a warning. The public design preview keeps the current binding. Use Enter to confirm **Roll back new orders to QOS** in the fixture. Check v4, switch stores, return and use **Preview activation** and **Activate Payments for new orders**. Check v5. Previews never write a route.
7. Try saving after a second administrator changes a revision. A conflict requires reloading. Switch to another store while a read is pending. Previous editor and history details disappear. Return to the first store and verify the late response cannot replace the current view. Simulated loss of access removes all payment details.

## Verify the service identity

Under **Route & readiness**, select **Check Payments read access**. Only an authorized administrator can request this diagnostic. QOS uses its own Microsoft Entra token to read the Stripe adapter manifest through Payments.Read. The fixture supplies a simulated response. If the adapter supports hosted AED card checkout, QOS asks Payments for the selected store’s enabled methods using the registered merchant reference and AED. The browser cannot supply the reference. A successful manifest read alone leaves merchant settings unverified. Check the merchant result separately. A disabled grant or paused checkout can return no methods. A stale route, outage or missing endpoint leaves the result unverified. This diagnostic never initiates a payment or tests Stripe credentials.

When AED card checkout is enabled, select **Check Stripe sandbox access** to request a separate read. QOS rechecks the selected route version and merchant settings. Payments matches the registered merchant and provider account against the serving sandbox binding before asking Stripe for an empty Checkout Sessions list. Only the verdict returns. A successful read does not confirm account ownership, create or refund access, webhook delivery or overall readiness. An inconclusive result can reflect restricted permissions, stale configuration or a service outage. Switching stores clears the result.

## Publish a checkout design

After **Save design draft**, run **Check sandbox setup** with no unsaved changes. Review the store and draft revision. Use Tab to reach **Publish checkout design**, then press Enter. The fixture runner dismisses the confirmation. Confirming in the portal publishes the saved design for the entire storefront. It leaves the payment route, provider account, destinations and existing attempts unchanged.

Only card designs with branding and the two editable English copy fields are supported here. Other overrides require separate review. Changing a field or branch invalidates the check. A route preview cannot authorize publication. The server checks administrator access, branch eligibility and route, design and draft versions under lock for this request. A lost acknowledgement requires reloading the store and checking the version and history before continuing. The local check does not verify provider access.

## Release boundary

The database suite covers tenant isolation, staff roles, branch scope, stale route and design versions, rejected destinations, non-card methods, public copy safety, draft publication through the existing versioned design service, and retained ownership during rollback. The browser run covers 360 px and 1280 px for both stores.

## Switch the processor for new orders

[QOS-247](https://linear.app/qosapp/issue/QOS-247) uses existing sandbox bindings only. [ZP-1141](https://linear.app/qosapp/issue/ZP-1141) tracks the separate Payments Studio publication workflow. This control changes the QOS owner of new orders across the selected store’s approved branches. It cannot create a binding, edit destinations, move existing obligations or change the provider account.

Apply migration 0070 separately after deployment approval. It grants the API tenant-scoped approval reads and execution of one restricted function. It creates no approval and grants no direct route writes. Before migration the portal remains preview-only.

1. In **Route & readiness**, verify the selected storefront and all branches. Resolve any pending design changes. Review the proposed direction. For activation, run the Payments and Stripe read checks. Confirm the exact application, merchant, provider account, published binding version, permissions, destinations and signed inbox against Payments Studio using the [adoption checklist](payment-route-adoption.md). Keep that publication stable through confirmation. Automated method discovery checks AED card availability only. For rollback, verify the legacy sandbox key, webhook and approved return destinations. Retain both processors for existing payments and refunds.
2. A separate authorized operator records approval using the migration owner connection in Development after reviewing that immutable source route. Use bound parameters for the reviewed tenant UUID, storefront UUID, source route UUID, destination owner (`legacy_qos` or `payments_service`), administrator subject and operator subject. The portal cannot issue approval. Expect exactly one row. Never supply credentials.

```sql
BEGIN;
SELECT set_config('qos.current_tenant_id', $1::text, true);
INSERT INTO qos.payment_route_approvals
  (tenant_id, source_route_id, target_owner, administrator_subject, approved_by)
SELECT tenant_id, id, $4, $5, $6
FROM qos.storefront_payment_routes r
WHERE tenant_id = $1::uuid AND storefront_id = $2::uuid AND id = $3::uuid
  AND processing_owner <> $4
  AND NOT EXISTS (SELECT 1 FROM qos.storefront_payment_routes newer
    WHERE newer.tenant_id = r.tenant_id AND newer.storefront_id = r.storefront_id
      AND newer.route_version > r.route_version)
RETURNING id, approved_at + interval '15 minutes' AS expires_at;
COMMIT;
```

3. The named administrator previews again within 15 minutes. Confirm the store and processor in the dialog. Activation rechecks the Payments manifest and merchant methods before taking the write lock. Rollback checks the local Stripe sandbox runtime independently. A successful switch appends the next immutable route version and a tenant audit event in one transaction. The approval cannot be reused after the version changes. Verify the current route and history after reload. On a lost response, reload before doing anything else.
4. Before use, an operator may revoke approval in the same tenant context with `UPDATE qos.payment_route_approvals SET revoked_at = clock_timestamp() WHERE id = $1 AND revoked_at IS NULL`. To reverse a completed switch, review the new source route, request fresh approval in the opposite direction and repeat. Reverting the API alone preserves the selected route. Keep migration 0070 and the route history intact.

## Development operator command (QOS-258)

After migration 0071 and separate operator provisioning, use this command for step 2 and revocation above. It does not switch a route, read Stripe, or publish a binding. The checks in step 1 and administrator confirmation in step 3 still apply.

### Provision once per named operator and storefront

Use the reviewed migration owner process. The migration grants no access. Use an individual Entra PostgreSQL login whose canonical UPN matches the operator email. Verify the operator and the administrator are different people, including aliases. Never allowlist a shared identity, owner, portal, Studio service or checkout login. Give the login only schema usage and execute on `qos.manage_route_approval(uuid,uuid,uuid,text,uuid,text,uuid)`. In the matching tenant context insert the exact tenant UUID, storefront UUID and database login into `qos.payment_route_operators`. No table access or membership in other application roles is required. Keep the operator separate from the staff administrator. Supply the operator with the internal store, tenant and staff identity UUIDs through the approved onboarding record.

### Review, issue and revoke

Run from a trusted host on the Development database network with the repository dependencies and Azure CLI signed in as that individual. Set `QOS_ENVIRONMENT=dev` and `QOS_OPERATOR_LOGIN` to the login UPN. The command uses a short-lived Azure CLI token and verifies TLS on the fixed QOS Development database. Do not pass a password, access token or database URL.

Example using synthetic IDs for rollback

```sh
node scripts/payment-route-approval.mjs '{"action":"preview","tenantId":"00000000-0000-4000-8000-000000000001","storefrontId":"00000000-0000-4000-8000-000000000002","administratorId":"00000000-0000-4000-8000-000000000003","targetOwner":"legacy_qos"}'
```

Compare the preview with the authorized merchant, published binding, account, branches and destinations. Use the same input with `action` set to `approve`. Add the returned `sourceRouteId` and a fresh UUID `requestId`. Retain this request until the administrator confirms. For activation, start a fresh preview for `payments_service`.

* Only an approved response authorizes confirmation. A lost response can be retried with the identical request and original ID. Retry cannot extend expiry or revive a revoked approval.
* To withdraw an unused approval, change only the action to `revoke` using the same operator login. Confirm the revoked response. If the route changed, verify history before taking any other action.
* To disable access, remove the operator mapping and revoke execute. Separately revoke any outstanding approvals under the owner procedure in the same transaction. Removing access alone leaves issued approvals valid until expiry. Preserve history. Do not remove migration 0070.
* Studio integration remains separate. Do not give Studio the operator login or forward a browser-supplied operator name.
