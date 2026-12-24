# QOS-246 · Development payment routing

## What changes

QOS now chooses the route at reservation, under the same basket lock that prevents overlapping payments. The first operator publication for a storefront supersedes its environment mapping. Stores without a publication retain the pilot flags. An adopted store with a broken configuration refuses new checkouts. It never falls through to a different merchant.

| Development storefront | Authorized location IDs | Registered host |
| --- | --- | --- |
| Quotes | `loc_quotes_al_ain_zoo`, `loc_quotes_hbz`, `loc_quotes_hct` | `quotes.dev.qosapp.com` |
| Azur | `loc_al-warqaa_a8e66638` | `azur.dev.qosapp.com` |

The Quotes public menu and Azur public payment settings identified these four locations on 16 December 2026. The older `loc_hbz-stadium_a02d8b1b` and the Azur negative fixture are excluded. The import compares IDs, slugs, active status and registered hosts against the target database. Review discrepancies before resolving them. Never merge two identities by display name.

* A permanent directory binds an application and event merchant UUID to one tenant, storefront, merchant reference and key. The API has read-only, tenant-scoped table access. Only the verified inbox calls the limited cross-tenant directory function. Neither a pilot flag nor a request field can reassign this identity.
* A published route records an incrementing QOS route version, owner, branch allowlist, return destinations, capabilities, Payments binding version and provider account UUID. Changes append a row with the operator and time.
* A new attempt stores the route ID and the published tenant settings `config_version` from 0068, or zero for defaults. A Payments attempt also stores `provider_account_id`. A legacy Stripe payment has no Payments account. Old attempts keep their original fields and null pins. Migration 0069 has no data backfill.
* Payments owns provider selection and the authoritative account pin. The current Payments v1 intent API accepts the merchant reference and has no account override or account field on reads. QOS records the account from the reviewed publication. Keep Payments publications stable during adoption and compare pins against Payments before promotion. A future account change requires coordinated publication on both sides.
* One signed inbox verifies application and merchant before receipt. A missing link or timed-out read returns 503. Only an authenticated read matching the payment ID, merchant reference, business key, amount and AED can settle. A replay, refund or delayed event uses the original attempt even after switching owners.

## Before rollout

1. Use the Development QOS admin connection for [0069](../drizzle/0069_storefront_payment_routes.sql) after 0068, under deployment approval. Apply it once through the existing migration process before deploying this API. Keep the previous API image and both existing environment mappings. No storefront or Payments deployment is required by the schema.
2. Compare Azure Development's two enabled published bindings with the QOS deployment settings. Use a read-only Payments operator session already scoped to this application. Save the two records outside the repository in the shape of [the synthetic example](../fixtures/storefront-payments/sandbox-routes.example.json). Verify both have the same enabled QOS destination and that its exact URL is the registered QOS Payments inbox. Use each merchant's event UUID to identify its row.
3. Keep provider credentials and access tokens out of the file. The account UUID is `payments.provider_accounts.id`. The Payments version is the published `account_binding_versions.config_version`. A draft or a newer unpublished head does not count. This query projects only non-secret fields. Supply the three UUID values as psql variables.

```sql
BEGIN READ ONLY;
SELECT b.application_id AS "applicationId", b.merchant_id AS "merchantId",
       m.external_reference AS "merchantReference", v.provider_account_id AS "providerAccountId",
       b.id AS "bindingId", v.config_version AS "bindingVersion", v.state, b.mode, b.provider,
       v.success_url AS "returnUrl", v.cancel_url AS "cancelUrl",
       v.grant_operations AS operations, v.grant_currencies AS currencies,
       v.grant_methods AS methods, v.grant_capabilities AS capabilities,
       d.id AS "destinationId", d.endpoint_url AS "inboxUrl"
FROM payments.account_bindings b
JOIN payments.account_binding_versions v ON v.binding_id = b.id AND v.state = 'published'
JOIN payments.merchants m ON m.id = b.merchant_id
JOIN payments.application_merchants am ON am.application_id = b.application_id
  AND am.merchant_id = b.merchant_id AND am.mode = b.mode AND am.provider = b.provider AND am.enabled
JOIN payments.provider_accounts a ON a.application_id = b.application_id
  AND a.id = v.provider_account_id AND a.sandbox_account_ref = am.sandbox_account_ref
JOIN payments.event_destinations d ON d.application_id = b.application_id
  AND d.id = v.destination_id AND d.enabled
WHERE b.application_id = :'application_id'::uuid
  AND b.merchant_id IN (:'quotes_id'::uuid, :'azur_id'::uuid)
  AND b.mode = 'sandbox' AND b.provider = 'stripe' AND b.routing_scope = 'default';
COMMIT;
```

Use `applicationId` once at the top level. Include the binding UUID, destination UUID, inbox URL and all four complete grant arrays for each store. Abort on a missing or extra row, wrong host, different destination, or unconfirmed grant. Never put a Payments database connection on QOS.

## Preview and scoped apply

Use Node 22 from the QOS repository with `DATABASE_ADMIN_URL` set to Development and the existing non-secret API, merchant, redirect and pilot environment settings. Keep the application on its restricted runtime identity. The operator script never calls a payment provider.

```sh
node --import tsx scripts/pilot-payment-routes.ts "$ROUTE_FILE"
```

Review both stores, four branches, zero writes and no issues. The first adoption proposes two routes. Check that both existing pilots use Payments, both return paths match exactly and no older merchant reference conflicts. The script accepts only the tested AED card grant, the registered success and cancellation pages and the Stripe checkout host. A blocked preview cannot authorize a write.

Following approval, recheck the Payments publication and use that preview's digest and the named operator's identity.

```sh
node --import tsx scripts/pilot-payment-routes.ts "$ROUTE_FILE" --apply "$REVIEWED_DIGEST" "$OPERATOR_SUBJECT"
node --import tsx scripts/pilot-payment-routes.ts "$ROUTE_FILE"
```

Apply rechecks the proposal under transaction locks. A stale change or a conflicting identity aborts the transaction. Repeating adoption proposes zero changes and preserves any subsequent owner switch. Re-preview after a serialization failure. Do not retry a stale approval automatically.

## Rollback and verification

To switch Azur alone, preview a separate file with `{"action":"switch","store":"azur","owner":"legacy_qos"}`. Use `quotes` for Quotes. Confirm a working legacy sandbox key and callback configuration on the API before switching. Checkout stays unavailable if those are missing. Check the single store, version and owner in the preview. Apply with the new digest only after approval. To restore, repeat with `"owner":"payments_service"` after checking the Payments binding still matches.

The environment flag only controls a store until first adoption. If reverting the API image, align its flags to the intended owners first. Retain all rows, account bindings and webhook credentials until old obligations and refunds drain. Do not reverse the schema while any version uses it.

* Check public settings for all four locations and confirm no merchant or account identifiers appear. Allow for the public cache. Confirm unsupported or unlisted branches remain unavailable.
* On approved disposable sandbox baskets, compare the original payment ID and account before and after the switch. Refresh and replay the same operation. Confirm the original event is applied once and the second store is unchanged. Use the separate approved rollback rehearsal for refund testing.
* Restore the owner and repeat the read-only preview. Record the revision IDs, observed counts and result on QOS-246. No real customer payment or production action is part of this procedure.

## Upgrading existing routes

Deploy the Payments comparison API first, including the reviewed column permissions for the API role. An older server rejects the new create field. Schedule the QOS rollout with the evidence import. Existing service routes without evidence block new checkouts until an administrator applies the reviewed adoption digest. Use the updated example and query above. The importer appends a route only when the old policy, version, account and identity are unchanged. A changed binding requires separate review. Refresh approvals after the route version advances.

Activation checks the current publication outside the route lock. Payments compares the same expectation inside the new attempt insert, closing the gap if publication changes after confirmation. A mismatch blocks new reservations. Replays use the original receipt. Historical attempts keep the policy of their original route. Rollback to legacy needs no Payments request. Never remove historical route rows.
