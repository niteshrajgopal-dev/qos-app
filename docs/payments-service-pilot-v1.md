# Payments service pilot v1 (QOS-220, QOS-221, QOS-222)

For stores migrated under QOS-246, follow [Development payment routing](payment-route-adoption.md) for owner changes, account pins and rollback. The flag and environment mapping instructions here apply to unmigrated stores.

Development sandbox only. No live processing path exists in QOS: `PAYMENTS_SERVICE_MODE` accepts only `sandbox`, and the legacy `PAYMENT_PROCESSING_ENABLED=false` behaviour of the current image is unchanged.

Contract: payments-platform branch `cursor/payments-sandbox-api` at contract commit `e5361b7` (`e5361b7e8f0de360a9e8d4940a1df925773c6f4b`) (`openapi/openapi.yaml`, `docs/OPERATIONS.md`, `examples/events`).

## What changes

- The storefront still calls `POST /api/public/checkout/payment-attempts`. QOS reads the customer's server-priced AED quote and picks a processing owner for each new obligation.
- QOS persists the owner, the business key (`qos:<tenant>:<attempt>`) and the idempotency key (`qos.<tenant>.<attempt>.create`) before it calls Payments. It also persists the Payments payment ID before it returns the hosted Checkout URL.
- The owner is `payments_service` only when the store's pilot flag is on and the tenant, storefront and branch match the server-side mapping. Otherwise it is `legacy_qos`, which is the existing QOS-43/QOS-44 Stripe Checkout path.
- The owner never changes after insert. Status, events, browser returns and refunds follow the stored owner, not the flag.
- Only the first successful create response carries the hosted URL. A replay with the same idempotency key returns the same payment ID with `next_action: null`. Suppose a customer retries while the obligation is unresolved or already paid. QOS then reconciles and returns the original attempt as `pending`, and it never starts a second payment. This is Nitesh Rajgopal's requirement.
- Signed `payment.status_changed` events for both stores arrive at one inbox, `POST /api/webhooks/payments`, signed with one destination key. This is Nitesh Rajgopal's requirement. QOS checks, in order: the Standard Webhooks v1 signature over the exact bytes (401 on failure), then that `application_id` is the QOS application (403), then the strict body (400). Only then does the signed `merchant_id` pick the store, by matching `PAYMENTS_QUOTES_EVENT_MERCHANT_ID` or `PAYMENTS_AZUR_EVENT_MERCHANT_ID`. An event for any other merchant gets 403 and nothing is recorded or fulfilled. Timestamps must be within ±300 seconds, and each `event_id` is recorded once, so a redelivery is applied once. Events carry status only, so QOS then reads the payment with its own token (`GET /v1/payment-intents/{id}`, Payments.Read) and fulfils only when `amount_minor` (exact decimal string), `AED`, the merchant and the business key match the attempt. The read's status is applied, at most once per event. On a mismatch QOS does not fulfil: the event is rejected with the reason and the attempt is flagged for reconciliation. If the read fails, the event stays received and QOS answers 503 so Payments redelivers. A valid event that arrives before QOS has linked the payment ID to its attempt is saved and answered with 503 (Nitesh Rajgopal's requirement). Payments acknowledges only 200 and 202 and retries 408, 429 and 5xx with backoff for up to 72 hours, so it redelivers. QOS never fulfils from the event body: once the ID is linked, the redelivery is verified with the same authenticated read, and the linking step also tries that read. A read that times out applies nothing and the delivery gets 503 again. A delivery of an event that is already processed returns 200 with no further effect. A create response never fulfils on its own: a terminal status in it also waits for a verified read. A terminal status is never regressed.
- Browser returns use `GET /api/public/checkout/payment-returns/latest` or `GET /api/public/checkout/payment-attempts/{id}`. Each read asks Payments for the status while the event is pending. Legacy returns keep the Stripe `session_id` lookup.
- Refunds use `POST /api/tenants/{tenantId}/checkout/payment-attempts/{attemptId}/refunds` and are administrator only. A legacy attempt is refunded through QOS's Stripe sandbox key. A service attempt is refunded through Payments (`POST /v1/payment-intents/{id}/refunds`) in AED, with the exact minor-unit amount as a decimal string. At `e5361b7` Payments refunds AED and USD payments, always in the payment's own currency.
- Refund status and corrections: a refund that first succeeded can later fail at Stripe. Payments then sends one correction `payment.status_changed` event (for example `refunded` back to `partially_refunded` or `succeeded`); the event still carries status only. QOS verifies the signature, reads the payment and checks the amount and `AED` exactly as for any event. After the verified payment read, QOS also reads each open or succeeded Payments refund of the attempt (`GET /v1/refunds/{id}`, Payments.Read) and checks its payment, amount and `AED`. If Payments later reports a succeeded refund as failed, QOS marks it failed and sets `reversed_at` once. That releases the amount back to the refundable balance exactly once, however many events or reads report it. If a refund read fails, the event stays received and QOS answers 503 so Payments redelivers. A refund that does not match the QOS refund is not applied, and the attempt is flagged for reconciliation.

## Per-store configuration (QOS API container app `ca-qos-dev-api`)

| Setting | Quotes | Azur | Default |
| --- | --- | --- | --- |
| Pilot flag | `PAYMENTS_PILOT_QUOTES_ENABLED` | `PAYMENTS_PILOT_AZUR_ENABLED` | unset, which means off; only `true` enables |
| Tenant | `ten_quotes_dev` | `ten_azur-caf_4a4b1b59` | code |
| Storefront | `stf_quotes_e748d7fc` | `stf_azur_08f83237` | code |
| Branch | any branch bound to the storefront | `loc_al-warqaa_a8e66638` | code |
| Merchant reference sent at create | `PAYMENTS_QUOTES_MERCHANT_REFERENCE` | `PAYMENTS_AZUR_MERCHANT_REFERENCE` | required when on |
| Payments merchant UUID that routes events | `PAYMENTS_QUOTES_EVENT_MERCHANT_ID` | `PAYMENTS_AZUR_EVENT_MERCHANT_ID` | required when on; keep it set while the store's service attempts drain |
| Return URL | `PAYMENTS_QUOTES_RETURN_URL` | `PAYMENTS_AZUR_RETURN_URL` | Quotes: required when on. Azur: always required, because legacy Azur checkouts also return there |
| Cancel URL | `PAYMENTS_QUOTES_CANCEL_URL` | `PAYMENTS_AZUR_CANCEL_URL` | Quotes: required when on. Azur: always required |

These settings are shared by both stores:

- `PAYMENTS_SERVICE_MODE=sandbox`.
- `PAYMENTS_SERVICE_BASE_URL`: the Payments API origin.
- `PAYMENTS_SERVICE_TOKEN_SCOPE=<Payments API Application ID URI>/.default`.
- `PAYMENTS_SERVICE_APPLICATION_ID`: the QOS application UUID registered in Payments. It is sent at create and is also the `application_id` every inbound event must carry.
- `PAYMENTS_SERVICE_EVENT_SIGNING_SECRET`: the single event verifier, a Key Vault reference to `kv-qos-dev-runtime/payments-qos-event-signing-secret`.
- `PAYMENTS_SERVICE_ALLOWED_REDIRECT_HOSTS`: defaults to `checkout.stripe.com`.

The Quotes branch mapping is "any bound branch" because existing code names two HBZ location IDs (`loc_quotes_hbz` and `loc_hbz-stadium_a02d8b1b`).

If Payments has stopped new checkouts, create returns 503 `new_checkouts_disabled` before anything is stored, replays included. On a first create QOS marks the attempt failed, releases the quote and tells the customer "No payment was taken." On a replay after a lost create response, the earlier request may have opened a checkout, so QOS keeps the original attempt pending and settles it once checkouts resume or its signed event can be verified.

A store with its flag on but its configuration incomplete returns 503 "Payments are temporarily unavailable for this storefront." QOS never falls back to legacy for that request.

Event routing reads each store's merchant UUID whether or not its flag is on, so events for a store that was rolled back still apply. Two stores configured with the same merchant UUID make the inbox answer 503 rather than guess.

The verifier secret is the single Payments destination key in `whsec_<base64 32 bytes>` form, the same base64 key as that destination's entry in the Payments worker's `SANDBOX_OUTBOX_ROUTES`. During rotation, both values are separated by a space. QOS holds no Payments admin credentials and no provider secret for this path. The storefront holds no secrets.

## Steps outside this repository (not performed by the agent)

1. **Entra:** assign the QOS API managed identity the app roles `Payments.Create`, `Payments.Read` and `Payments.Refund` on the Payments API registration. QOS requests the token with scope `<Payments API Application ID URI>/.default`. QOS checks the token's `roles` claim and does not call Payments without the role.
2. **Payments registration** (payments-platform `docs/OPERATIONS.md`, "Enabling the development sandbox API"):
   - Register the QOS client in `payments.applications` with status `sandbox`.
   - Add one Stripe entitlement per store in `payments.application_merchants`, each with a non-secret `sandbox_account_ref` for the existing QOS-QUOTES-DEV Stripe sandbox.
3. **Payments routes:** add one entry per store to the Payments API's `SANDBOX_CHECKOUT_ROUTES` backend secret reference.
   - Both entries use the QOS-QUOTES-DEV test key. Its QOS copy is the reference `kv-qos-dev-runtime/stripe-secret-key`; copy the key between vaults without ever writing the value down.
   - `success_url` and `cancel_url` must equal the store's `PAYMENTS_<STORE>_RETURN_URL` and `PAYMENTS_<STORE>_CANCEL_URL`, so each checkout returns to its own storefront.
4. **Event destination:** create one Payments event destination for the QOS application, not one per store (payments-platform `docs/OPERATIONS.md`: one `payments.event_destinations` row plus one `SANDBOX_OUTBOX_ROUTES` entry with a single key).
   - Its endpoint is `https://<QOS API FQDN>/api/webhooks/payments`.
   - Put its key in `kv-qos-dev-runtime/payments-qos-event-signing-secret` and reference it from `PAYMENTS_SERVICE_EVENT_SIGNING_SECRET` on `ca-qos-dev-api`. Don't store the value directly.
   - Remove any per-store event signing settings and their per-store Key Vault references from earlier drafts of this pilot. QOS no longer reads them; the pull request lists the names.
5. **Stripe dashboard:** no change. The shared-sandbox Stripe events that Payments creates carry no QOS metadata, so the legacy QOS Stripe webhook acknowledges them as `not_qos_owned`.
6. **Currency:** at `e5361b7` the Stripe sandbox adapter accepts AED in fils from 200 to 99999999 and never substitutes currency. QOS sends exact AED minor units. A quote below AED 2.00 gets 422 `unsupported` before Payments stores anything; QOS marks the attempt failed and tells the customer "No payment was taken."

## Rollback per store

Lead with the QOS flag. The rollback for each store is that store's QOS per-merchant pilot flag. Turning it off stops new Payments checkouts for that store while existing service payments drain: their signed events, payment and refund reads, refunds and refund corrections keep working. Change nothing in Payments.

Quotes:

1. Set `PAYMENTS_PILOT_QUOTES_ENABLED=false`, or remove it, on `ca-qos-dev-api`, then restart the revision. New Quotes checkouts go back to `legacy_qos` immediately. Azur is unaffected.
2. Leave the `PAYMENTS_QUOTES_*` settings (especially `PAYMENTS_QUOTES_EVENT_MERCHANT_ID`), the shared event destination, its Key Vault reference and the Payments route in place. Existing Quotes service attempts still need them for events, status reads, refunds and refund corrections.
3. List unresolved service attempts with the inventory query below. Each one keeps its quote blocked until it is reconciled; a read of the attempt reconciles it. A Checkout Session expires 24 hours after it opens, so the store has drained when no service attempt is unresolved.
4. After every Quotes service attempt is terminal and refunded or settled, you may remove the Quotes route on the Payments side. The single event destination stays while Azur uses it.

Azur: use the same steps with `PAYMENTS_PILOT_AZUR_ENABLED` and the `PAYMENTS_AZUR_*` settings. Quotes is unaffected.

Payments-side options, only after the QOS flag:

- **Backstop: `PAYMENTS_SANDBOX_NEW_CHECKOUTS=disabled`** on the Payments API (default `enabled`). Every create, for every application and merchant, returns 503 `new_checkouts_disabled`; reads, refunds, the Stripe callback, reconciliation and event delivery keep running. Use it only when the QOS flag cannot be changed, or to stop all merchants at once. QOS handles it as described above.
- **Full shutdown: `PAYMENTS_SANDBOX_API=disabled`.** This is not a store rollback. It takes down every sandbox operation, including `GET` of payments and refunds and the Stripe callback, so QOS cannot verify an event for a customer who has just paid and cannot fulfil that order. Use it only after the drain has finished, or when serving must stop, for example a suspected key compromise.

Rollback never touches the other store or legacy attempts. To roll back the code, deploy the previous image only after both flags are off and no service attempt is unresolved. Migration 0067 is additive and the old image writes legacy attempts through the column default.

### QOS-222 rollback rehearsal

Two tabs can obtain different quotes for the same customer's basket version. QOS locks the basket while reserving a payment attempt, then releases the lock before contacting either provider. While payment is unresolved or flagged for reconciliation, a competing quote for that version returns HTTP 409 with `code=payment_open` and `field=quotePublicId`. Use the returned `paymentAttemptPublicId` to check status. If the ID is missing, use the [basket obligation read](storefront-checkout-contract-v1.md#basket-payment-obligations-qos-251).

After success, QOS blocks a second payment for that basket version, including quotes issued after settlement. A competing quote returns `already_paid` even after it expires. A repeat purchase requires a new basket version and uses the current route. A confirmed payment cancellation, expiry or failure without a reconciliation flag permits another attempt. Quote expiry alone gives no evidence of payment status.

Retry a refund with its original operation ID. Overlapping requests return the same pending refund. If a submitter stops responding, the same operation can retry after two minutes with the original provider idempotency key. A known timeout can retry immediately. A rejected retry cannot release funds held by an earlier unconfirmed request. A late timeout cannot undo a verified result. QOS releases its database locks before calling the provider.

Reproduce the integration checks using the disposable PostgreSQL 16 database from CI. The suite resets the QOS schema, so both database URLs must point to that isolated test instance. Run `npm test -- src/lib/payments-service/payments-pilot.test.ts -t "per-store rollback"`. The tests exercise the real QOS routes, signature verifiers, database and refund routing with simulated Payments and Stripe responses.

For a separate provider-backed rehearsal, use an isolated sandbox with its own database, test credentials and callback destinations. Never direct these callbacks to the shared pilot.

1. Start a legacy checkout and leave it open. Enable that store's pilot, start a different checkout through Payments and leave it pending. Record the redacted attempt, owner, amount and currency for each.
2. Disable just that store's pilot. Preserve its merchant mapping, callback destination and verification keys. Retry each original operation, try a new key and repeat from another tab for the unchanged basket. Check that the original attempts remain the only ones for those purchases. Start a new purchase on each storefront and check that only the selected store has switched to legacy.
3. Finish both pending checkouts. Delay confirmation of the Payments read and replay both signed callbacks. Check that a timeout leaves the event retryable, that the verified result survives a late create response and that refresh returns the correct attempt. Confirm one provider payment and one QOS success per purchase. Sandbox checkout does not fulfil an order.
4. Refund each original payment through QOS. Repeat the same refund operation and check for one provider refund per payment and the original owner on each QOS refund. Repeat with the other store selected. Retain redacted timings and counts with the test evidence.

## QOS-220 inventory (read-only)

Run with the admin connection:

```sql
SELECT t.public_id AS tenant, a.processing_owner, a.status, a.provider_mode,
       count(*) AS attempts,
       count(*) FILTER (WHERE a.business_payment_key IS NULL) AS missing_key,
       count(*) FILTER (WHERE a.needs_reconciliation) AS needs_reconciliation
  FROM qos.storefront_checkout_payment_attempts a
  JOIN qos.tenants t ON t.id = a.tenant_id
 GROUP BY 1, 2, 3, 4
 ORDER BY 1, 2, 3, 4;
```

After migration 0067:

- Every pre-existing row has owner `legacy_qos` and key `qos-legacy:<public_id>`. The key is unique per tenant.
- Those rows keep their Stripe session reference, so the legacy webhook, the `session_id` return lookup and refunds all stay with QOS.
- Rows written by the previous image during the deploy window have a NULL key until the new image is live. They are still legacy-owned.

## Storefront follow-ups (quotes and azur repositories)

These steps use checkout contract version 1. Version 2, the public payment settings endpoint and the polling rules are described in `storefront-checkout-contract-v1.md`; moving to them is optional.

- **Before redirecting:**
  - Store `paymentAttemptPublicId` from the create response, for example in session storage keyed by storefront.
  - Follow `handoff.url` only when `status` is `provider_handoff`. For `pending` or `unknown`, go to the return page.
- **Return page:**
  - If `session_id` is present, keep the legacy lookup.
  - Otherwise, or on a 404, call `GET /api/public/checkout/payment-returns/latest`, or the attempt outcome route with the stored ID.
  - Poll with backoff while `status` is `pending`, `provider_handoff` or `unknown`.
  - A browser return is not proof of payment.
- **Retry:** pressing pay again may return the same `paymentAttemptPublicId` as `pending`. Show the pending state, not an error.
- **503 "No payment was taken":** show a sentence-case retry-later message in English and Arabic (RTL), with no all-caps and no large text, and make sure it fits at 360px.
- **Azur:** add its own return and cancel pages at the URLs configured above. Send `storefrontPublicId=stf_azur_08f83237` and `locationPublicId=loc_al-warqaa_a8e66638` on every checkout call.
