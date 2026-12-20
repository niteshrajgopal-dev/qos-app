# Storefront payment setup

This walkthrough uses disposable Quotes and Azur Café records. It covers an administrator's design draft and a rehearsal of a change to the processor for new orders. The editor supports saving a draft and publishing a reviewed checkout design. All examples use sandbox AED card checkout. No switch, deployment, real checkout or provider request is part of the walkthrough.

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
6. Select **Preview rollback**. The result shows the current processor and proposed legacy QOS processor for new orders in this store. A missing legacy configuration produces a warning. The public design preview keeps the current binding. The runner then supplies a separate rolled-back fixture. Use **Preview activation** there to inspect the reverse change. Neither operation writes a route.
7. Try saving after a second administrator changes a revision. A conflict requires reloading. Switch to another store while a read is pending. Previous editor and history details disappear. Return to the first store and verify the late response cannot replace the current view. Simulated loss of access removes all payment details.

## Verify the service identity

Under **Route & readiness**, select **Check Payments read access**. Only an authorized administrator can request this diagnostic. QOS uses its own Microsoft Entra token to read the Stripe adapter manifest through Payments.Read. The fixture supplies a simulated response. If the adapter supports hosted AED card checkout, QOS asks Payments for the selected store’s enabled methods using the registered merchant reference and AED. The browser cannot supply the reference. A successful manifest read alone leaves merchant settings unverified. Check the merchant result separately. A disabled grant or paused checkout can return no methods. A stale route, outage or missing endpoint leaves the result unverified. This diagnostic never initiates a payment or tests Stripe credentials.

When AED card checkout is enabled, select **Check Stripe sandbox access** to request a separate read. QOS rechecks the selected route version and merchant settings. Payments matches the registered merchant and provider account against the serving sandbox binding before asking Stripe for an empty Checkout Sessions list. Only the verdict returns. A successful read does not confirm account ownership, create or refund access, webhook delivery or overall readiness. An inconclusive result can reflect restricted permissions, stale configuration or a service outage. Switching stores clears the result.

## Publish a checkout design

After **Save design draft**, run **Check sandbox setup** with no unsaved changes. Review the store and draft revision. Use Tab to reach **Publish checkout design**, then press Enter. The fixture runner dismisses the confirmation. Confirming in the portal publishes the saved design for the entire storefront. It leaves the payment route, provider account, destinations and existing attempts unchanged.

Only card designs with branding and the two editable English copy fields are supported here. Other overrides require separate review. Changing a field or branch invalidates the check. A route preview cannot authorize publication. The server checks administrator access, branch eligibility and route, design and draft versions under lock for this request. A lost acknowledgement requires reloading the store and checking the version and history before continuing. The local check does not verify provider access.

## Release boundary

The database suite covers tenant isolation, staff roles, branch scope, stale route and design versions, rejected destinations, non-card methods, public copy safety, draft publication through the existing versioned design service, and retained ownership during rollback. The browser run covers 360 px and 1280 px for both stores.

[QOS-247](https://linear.app/qosapp/issue/QOS-247) remains open. The QOS API reads the recorded Payments binding. [ZP-1141](https://linear.app/qosapp/issue/ZP-1141) tracks the audited operations needed for provider validation, route publication and rollback. Connecting those actions requires the proper service authorization and version checks. Existing attempts, events and refunds must keep their recorded processor. No added database grants, migration or tenant application changes are included here.
