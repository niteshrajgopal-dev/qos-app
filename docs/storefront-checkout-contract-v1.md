# Storefront payment settings and checkout contract v1 (QOS-243)

This is the provider-neutral contract between QOS and independent storefronts. It builds on `payments-service-pilot-v1.md`. The examples in `fixtures/storefront-payments/v1/` are generated from code and checked by tests, so they are the source of truth for exact shapes.

| Fixture | Covers |
| --- | --- |
| `quotes.json` | Quotes: tenant-admin read/draft/publish, public settings, checkout v1 and v2 |
| `azur.json` | Azur, including a branch the mapping does not authorize |
| `unregistered.json` | A store with no server-side mapping and no return URLs of its own; checkout is refused |
| `polling-semantics.json` | Early events, timeouts, redelivery, duplicates and what the storefront sees |

Regenerate after an intentional change with `UPDATE_STOREFRONT_PAYMENT_FIXTURES=1 npx vitest run src/lib/payments-settings/fixtures.test.ts`.

## Settings model

Settings are keyed by tenant, storefront and authorized branch. They have two sections.

- **Operator section.** Registration, merchant reference, event merchant UUID (`merchant_id`), environment, currency, return and cancel URLs, redirect allowlist, capability flags and processing owner. It comes from the [versioned operator route](payment-route-adoption.md) after adoption. Unmigrated stores use the deployment mapping. Tenant writes cannot alter either source.
- **Tenant section.** Payment methods (enabled list and default), checkout copy overrides and button branding. A tenant administrator edits it as a draft and publishes it as a numbered `config_version`.

`config_version` starts at `0`, meaning built-in defaults. Each publish increases it by one per storefront. Published rows are immutable (a database trigger enforces this), and a storefront has at most one draft. A publish is re-validated against the store's current capabilities.

Capabilities are `enabled`, `disabled` or `unconfirmed`. A tenant can only enable a payment method whose capability is `enabled`. Today only `card` is enabled; wallets stay `unconfirmed` until there is evidence for the Stripe sandbox account.

## Unregistered storefronts

A storefront is registered only when both its tenant and its storefront match the server mapping (Quotes and Azur today). Only registered storefronts have approved return and cancel URLs of their own.

QOS refuses a new checkout for an unregistered storefront whenever a redirect would send its customer to a storefront: that is, when `STRIPE_CHECKOUT_SUCCESS_URL` and `STRIPE_CHECKOUT_CANCEL_URL` are set (they point at Quotes on `ca-qos-dev-api`) or when `CHECKOUT_PAYMENT_RETURN_BASE_URL` is set. The create route answers 403 with `{ "error": "Checkout is not available for this storefront yet. No payment was taken.", "field": "storefrontPublicId" }` on contract versions 1 and 2, before any attempt is saved or any provider is called. The storefront should show the `error.storefrontNotRegistered` copy and not retry. The public settings report `checkoutAvailable: false` for its branches.

The block depends only on registration. A `legacy_qos` owner never triggers it, so Quotes and Azur keep today's checkout on both paths. With no redirect settings (local development), the redirect comes back to the QOS app itself and checkout is allowed.

## Legacy return URLs per store

Adopted stores use their published, registered URLs on both paths. On rollback QOS adds the session ID placeholder for Stripe. Unlisted branches remain unavailable. The rules below apply before adoption.

The server-wide `STRIPE_CHECKOUT_SUCCESS_URL` and `STRIPE_CHECKOUT_CANCEL_URL` belong to Quotes. Each store mapping in `src/lib/payments-service/config.ts` says where its legacy QOS Stripe checkouts return:

| Store | Legacy return | Success URL sent to Stripe | Cancel URL sent to Stripe |
| --- | --- | --- | --- |
| Quotes | `server_checkout_urls` | the server-wide redirect, unchanged | the server-wide redirect, unchanged |
| Azur | `storefront_urls` | `PAYMENTS_AZUR_RETURN_URL` with `session_id={CHECKOUT_SESSION_ID}` appended unless it already has the placeholder | `PAYMENTS_AZUR_CANCEL_URL` |

So an Azur checkout returns to Azur whether `PAYMENTS_PILOT_AZUR_ENABLED` is on or off. Stripe substitutes the session ID, and Azur's success page resolves it through `GET /api/public/checkout/provider-sessions/{session_id}/outcome?contractVersion=1&storefrontPublicId=…&locationPublicId=…`. Azur's current success page already reads `session_id` (a `cs_` value) and calls that route, so the Azur repo needs no change.

If either Azur URL is missing, is not HTTPS, has a fragment, or the two are on different origins, QOS refuses a new legacy Azur checkout with 503 `{ "error": "Payments are temporarily unavailable for this storefront. No payment was taken." }` before any attempt is saved or Stripe is called. It never falls back to the Quotes redirect. The public settings report `checkoutAvailable: false` for Azur's legacy branches in that state, and the operator section shows it as `legacyCheckoutReturn: { source, ready }`. The storefront should show `error.paymentsUnavailable`.

## APIs

| Method and path | Who | Purpose |
| --- | --- | --- |
| `GET /api/tenants/{tenantId}/storefronts/{storefrontPublicId}/payment-settings` | any active staff member of the tenant | Current settings (both sections), the draft and a public preview |
| `PUT .../payment-settings/draft` | tenant administrator | `{ expectedDraftRevision, tenant }`; 409 when the revision is stale |
| `POST .../payment-settings/publish` | tenant administrator | `{ expectedConfigVersion, expectedDraftRevision }` |
| `GET /api/public/storefronts/{storefrontPublicId}/payment-settings?contractVersion=1` | public, no session | The customer-safe subset |

Request bodies are strict. Any key outside the tenant section, such as `tenantPublicId`, `merchantId`, `processingOwner` or `returnUrl`, is rejected with 400 and names the field. A staff member of another tenant gets 403; a storefront outside the tenant in the path gets 404.

The public response is cached for 60 seconds. It is served separately from the storefront manifest because the manifest is cached per release while pilot flags and settings change independently. Old manifests need no change: a storefront that never reads this endpoint keeps today's behaviour, and one that reads it before any publish gets the defaults.

The public subset never contains merchant identifiers, Payments application or account IDs, Key Vault references, environment variable names, flags or missing-configuration lists. `assertPublicPaymentSettingsAreSafe` blocks such a response at runtime, and the tests scan every fixture for them.

## Checkout copy and branding

The copy catalogue has the seven customer-safe status titles and bodies (approved English and Arabic from the existing outcome messaging) plus four action and error strings, whose Arabic was approved on QOS-243. Every default entry has Arabic, so `arabicPendingApproval` is empty. It lists a key again only when a tenant overrides that key's English without supplying Arabic. Each entry carries `announce` (`polite`, `assertive` or `none`) for a live region and a `maxLength`.

Tenants may override titles and action labels, not the sandbox disclosure bodies. Overrides must fit the length limit, contain no markup or control characters and not be all capitals. An English override clears that key's Arabic text until an Arabic override is supplied.

Branding sets the button background and text colours as a pair with a contrast ratio of at least 4.5:1, and a corner radius. Without a published value, the background is the storefront theme's primary colour and the text colour is whichever of white or near-black reads better.

## Checkout contract version 2

The successful version 1 payment, status and latest-return response shapes are unchanged. Existing Quotes and Azur clients can continue sending `contractVersion: 1`.

A storefront opts in by sending `contractVersion: 2`. The response is `{ checkout }` with:

- `paymentAttemptPublicId`: the `qos_attempt_id`, unchanged name.
- `status`: the existing customer-safe enum (`pending`, `provider_handoff`, `unknown`, `succeeded`, `failed`, `cancelled`, `expired`) and `isTerminal`.
- `totalMinor` (integer AED minor units) and `currency`.
- `nextAction`: `redirect` with a URL from the allowlist, `poll` with `afterMs`, or `show_result`.
- `links.status` and `links.return`: relative URLs that already carry `contractVersion=2`, the storefront and the branch.
- `polling` and `messaging`.

Version 2 create rejects server-owned fields in the body (`tenantId`, `merchantId`, `processingOwner`, `configVersion`, `returnUrl` and similar) with 400.

**Resume.** To resume, re-send the same create request. QOS reuses the open attempt for that quote and returns the same redirect; it does not create a second payment. A status read never offers the redirect again.

## Basket payment obligations (QOS-251)

`GET /api/public/checkout/payment-obligations` requires the verified customer session. The storefront proxy supplies its trusted `storefrontPublicId` and `locationPublicId`, plus `basketPublicId` and integer `basketVersion` from the original server basket. Send `contractVersion=1` or `contractVersion=2`. Each query parameter is required exactly once. Both versions use the same envelope.

```json
{
  "obligation": {
    "contractVersion": 2,
    "state": "open",
    "paymentAttemptPublicId": "pa_example",
    "quotePublicId": "qt_example",
    "basketPublicId": "bsk_example",
    "basketVersion": 7
  }
}
```

QOS verifies the active basket against the customer, tenant, storefront, location and version. The read never creates or rebinds a basket, contacts a provider or looks up a latest receipt. All responses include `Cache-Control: private, no-store` and `Vary: Cookie`.

| State | Meaning | Storefront action |
| --- | --- | --- |
| `none` | No unresolved attempt on this basket and no settled success on this version. Both payment and quote IDs are null. | After expiry, offer an explicit action to request a fresh quote. Keep the payment operation ID and recheck checkout settings. |
| `open` | Pending, handed off, unknown or awaiting reconciliation on any version of this basket. | Keep Pay off. Check the returned attempt by ID. |
| `paid` | QOS recorded success, including subsequently refunded payments. | Check the matching receipt by ID. A repeat purchase requires a new basket version. |

An edit does not cancel a provider session. For an open payment on an older version of the same customer basket, the obligation and the payment_open conflict also include `blockingBasketVersion`. The obligation's `basketVersion` still identifies the active version that was checked. The two IDs belong to the older version. Use them for status only. Never bind its receipt or paid state to the edited version. Other baskets and other customers remain independent.

When creating or replaying an accepted payment, QOS rechecks the basket and attempt after provider I/O. A changed basket or a handoff that is no longer active gets a status-only response for the original attempt. Contract v2 returns `poll`. Contract v1 returns `pending` with the merchant return URL. Neither response authorizes opening a hosted session. Before navigating externally, recheck that the live customer and exact basket, version, attempt and quote still match an open obligation.

Treat any failed or mismatched response as unresolved. A 401, 403 or 404 must never release the quote. QOS returns 404 for unknown or other customers’ baskets. A valid but mismatched storefront or location on the customer’s own basket returns 403. A 409 on `basketVersion` requires reloading the basket. Keep any prior checkout separate. Retry the read on 429 or transient server errors. Never substitute a latest receipt or automatically submit a payment.

### Checkout conflicts

HTTP 409 responses keep the existing `error` text and `field`. Use `code` for decisions on both contract versions. The two payment conflicts include the signed-in customer's blocking `paymentAttemptPublicId` and `quotePublicId`. A conflict alone cannot confirm an order or clear a basket.

| Code | Handling |
| --- | --- |
| `payment_open`, `already_paid` | Check the original attempt. Both take precedence over expiry of a competing quote. |
| `quote_expired` | Read the exact obligation before offering a replacement. |
| `basket_version_conflict`, `quote_version_conflict` | Reload the relevant state and require an explicit decision. |
| `conflicting_operation` | The operation ID was already used with a different request. Recover the original operation. |
| `lines_ineligible`, `prices_changed`, `unsupported_currency` | Resolve the basket or currency issue before starting checkout. |

A successful read is a snapshot. The payment POST locks the basket and rechecks both processing owners before reserving an attempt. A second tab cannot use an earlier `none` or a new quote after settlement to charge the same version again. Replays remain bound to their original attempt and processor across merchant rollback. A confirmed failed, cancelled or expired payment releases the version only when reconciliation is clear and there is no other blocking attempt.

## Polling

Start polling `links.status` after 2 seconds, multiply the delay by 1.5 each time, cap it at 15 seconds, and retry on 429, 502, 503 and 504. Stop when `isTerminal` is true. After 10 minutes, stop automatic polling and show the `status.unknown` copy with a manual refresh; the attempt is not failed.

This matches the server behaviour on main:

- An event that arrives before the Payments ID is linked is saved as `received` and answered 503. The customer still sees the previous status and keeps polling.
- A verification read that times out is answered 503. The status does not change.
- The redelivery after linking applies once (200). The customer sees the verified status.
- Later duplicates return 200 `duplicate` and change nothing.
