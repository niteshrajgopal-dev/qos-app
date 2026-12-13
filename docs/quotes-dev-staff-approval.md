# Quotes Development administrator access

One named applicant uses their existing work Microsoft account. QOS creates a staff record on first sign-in without a local password or mailbox challenge. That record starts with no memberships. A separate platform operator reviews the request and grants the Quotes role. No migration or new HTTP approval endpoint is required.

## Development rollout

1. Verify the dedicated single-tenant Entra web application `qos-staff-dev`. Its only redirect must be `https://ca-qos-dev-api.gentleplant-cc8574e8.uaenorth.azurecontainerapps.io/api/staff-auth/callback/microsoft`. Keep implicit and public-client flows off. The application requests only `openid profile`. The portal lists the default delegated `User.Read` permission. QOS makes no Graph or mailbox calls and needs no tenant-wide consent. Leave Payments and storefront clients untouched.
2. Confirm the named directory user object and verify there is no existing QOS staff record for the approved address. Stop on a collision. Do not link a password account, use a shared administrator, set a verified flag or copy a verification token.
3. Before rollout, provision an application credential for this registration only. Store the value directly in `kv-qos-dev-runtime` under `qos-staff-dev-entra-client-secret` and record the expiry for renewal. Use a managed-identity Key Vault reference on the QOS development API. Keep the value out of local files, command arguments, logs, issues and client settings. Do not reuse the Better Auth session secret.
4. Configure the revision with the protected settings below. Confirm the existing staff session secret remains in place. Keep old revisions out of traffic before starting the approval window. Record its start in UTC before the applicant signs in. Avoid logging request bodies, authentication headers, callback parameters or tokens.

| API setting | Source |
| --- | --- |
| `QOS_ENVIRONMENT` | `dev` |
| `STAFF_BETTER_AUTH_URL` | `https://ca-qos-dev-api.gentleplant-cc8574e8.uaenorth.azurecontainerapps.io` without a trailing slash |
| `STAFF_ENTRA_TENANT_ID` | Directory ID |
| `STAFF_ENTRA_CLIENT_ID` | Application (client) ID of the dedicated staff app |
| `STAFF_ENTRA_USER_ID` | Approved person's directory object ID |
| `QUOTES_DEV_ADMIN_EMAIL` | Private address used to label the staff record |
| `STAFF_ENTRA_CLIENT_SECRET` | Server-side secret reference to the app credential |

The signed ID token must bind the directory, application and user IDs, issuer, nonce and subject. The authorization code flow uses PKCE. QOS discards Microsoft tokens and leaves mailbox verification false. Account linking, local registration, other social providers and invitation redemption for this applicant are unavailable during the pilot. The applicant can request only Quotes. A partial Entra setup keeps registration and alternative social providers closed. Existing verified staff retain password sign-in.

If the pilot is disabled entirely, local signup is available only with a configured private Azure Communication Services sender. This separate path uses `STAFF_EMAIL_ACS_ENDPOINT`, `STAFF_EMAIL_SENDER` and an optional `STAFF_EMAIL_MANAGED_IDENTITY_CLIENT_ID`. Legacy verification links are disabled. A password account cannot satisfy this operator command. No email service is needed for the pilot.

## Applicant

Open the development `/staff/sign-in` page, select **Continue with Microsoft** and use the existing approved work account. Confirm that the prompt requests only sign-in and profile details. On `/staff/request-access`, submit the preselected `ten_quotes_dev` request. Give only the request ID to the operator over the approved private channel. The operator must confirm the applicant initiated that exact request.

## Platform operator

Use Node 22 and `npm ci` from the reviewed revision on a private runner with access to the development database. The standalone API image does not contain the operator command. Use a job protected from edits by applicants. Supply the following inputs at runtime and keep the job's environment, standard input and shell trace private.

| Protected setting | Value |
| --- | --- |
| `QOS_ENVIRONMENT` | `dev` |
| `DATABASE_URL` or the standard QOS database fields | Development server `psql-qos-dev`, database `qos_db`, using a login able to assume `qos_app`. The job never needs a migration login. |
| `PLATFORM_OPERATOR_API_KEY` | The existing platform operator secret from protected configuration |
| `QUOTES_DEV_OPERATOR_SUBJECT` | The authenticated operator's opaque audit identifier, supplied by the trusted job |
| `STAFF_ENTRA_TENANT_ID`, `STAFF_ENTRA_CLIENT_ID`, `STAFF_ENTRA_USER_ID`, `QUOTES_DEV_ADMIN_EMAIL` | The same approved identifiers and email as the API, supplied independently of the request. The operator needs no app credential. |
| `QUOTES_DEV_APPROVAL_START` | UTC ISO timestamp with a trailing Z, recorded after rollout and before first sign-in. The window is 24 hours. |
| `QUOTES_DEV_REQUEST_ID` | The exact pending request UUID confirmed with the applicant |

Run the preview first. Supply the operator's key on standard input from the protected operator session, separately from the expected value in the job. The example assumes the session mounts the presented key as a private file.

```sh
npm run staff:quotes-admin < "$OPERATOR_KEY_FILE"
```

Once the preview reports eligibility and the scope matches the approval, run the apply step once with the same protected settings.

```sh
npm run staff:quotes-admin -- --apply < "$OPERATOR_KEY_FILE"
```

The transaction checks eligibility again, enforces row-level security as `qos_app`, locks the pending request and staff user, and writes the decision, membership, branch scopes and operator audit together. It refuses a changed branch set, an active membership in another business, an existing Quotes membership, a mismatched Microsoft identity, a password or a second linked account, or a replay. If the result is uncertain, inspect the decision and audit before retrying. An already approved request cannot be applied again.

## Acceptance and removal

- Confirm one active administrator membership in Quotes. Check HBZ Stadium, HCT Academic City and Al Ain Zoo, and confirm another tenant is denied. Administrator access is tenant-wide and includes staff management and publishing. New branches may become visible later.
- Match the request ID to one `staff.access_request.approve` audit event with actor class `operator` and decision version 2. Keep personal details, request IDs and authentication material out of shared tickets.
- Remove the one-use job inputs. The 24-hour window limits approval. Membership continues until revoked. To remove the membership, a different authorized Quotes administrator must use the normal revocation flow. Confirm access is denied afterward.
- Keep credential rotation and sandbox refunds as separate operations. Neither is performed by this command.
