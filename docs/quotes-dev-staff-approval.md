# Quotes Development administrator access

Use this procedure for an approved, named applicant in Quotes Development. The operator command runs from a reviewed checkout on a private runner. There is no new HTTP grant endpoint or database migration. Deployment alone grants no access.

## Before registration

1. Configure QOS staff authentication on the HTTPS development origin. Use a working private mailbox and an approved Azure Communication Services email sender. Set `STAFF_EMAIL_ACS_ENDPOINT` to the HTTPS service endpoint and `STAFF_EMAIL_SENDER` to the verified sender address. The API uses its managed identity. Set `STAFF_EMAIL_MANAGED_IDENTITY_CLIENT_ID` only to select a user-assigned identity. Limit its email sending permission to that resource.
2. Check delivery with a private test mailbox. Missing configuration disables public password registration. Existing verified staff retain password sign-in. Legacy staff verification links are disabled. Do not enable request body, credential or message-content logging.
3. After all old API revisions stop receiving requests, record the UTC start of the approved registration window. Confirm the nominee has no pre-existing staff login. Stop and investigate an unexpected account. Never use the shared administrator, mark an email verified manually, or send verification material through support channels.

## Applicant

Open `/staff/sign-in`, create a staff account with the approved address and a private password, then enter the eight-digit code on the same site. A code expires after five minutes. To replace it, sign in again with the correct password. Never verify a registration you did not initiate.

Sign in after verification. Under `/staff/request-access`, submit a request for `ten_quotes_dev`. Give only the request ID to the operator over the approved private channel. Confirm the applicant initiated this exact request before proceeding.

## Platform operator

Use Node 22 and `npm ci` from the reviewed revision on a private runner with access to the development database. The standalone API image does not contain the operator command. Use a job protected from edits by applicants. Supply the following inputs at runtime and keep the job's environment, standard input and shell trace private.

| Protected setting | Value |
| --- | --- |
| `QOS_ENVIRONMENT` | `dev` |
| `DATABASE_URL` or the standard QOS database fields | Development server `psql-qos-dev`, database `qos_db`, using a login able to assume `qos_app`. The job never needs a migration login. |
| `PLATFORM_OPERATOR_API_KEY` | The existing platform operator secret from protected configuration |
| `QUOTES_DEV_OPERATOR_SUBJECT` | The authenticated operator's opaque audit identifier, supplied by the trusted job |
| `QUOTES_DEV_ADMIN_EMAIL` | The independently approved address from the private review |
| `QUOTES_DEV_APPROVAL_START` | UTC ISO timestamp with a trailing Z, recorded after rollout and before signup. The window is 24 hours. |
| `QUOTES_DEV_REQUEST_ID` | The exact pending request UUID confirmed with the applicant |

Run the preview first. Supply the operator's key on standard input from the protected operator session, separately from the expected value in the job. The example assumes the session mounts the presented key as a private file.

```sh
npm run staff:quotes-admin < "$OPERATOR_KEY_FILE"
```

Once the preview reports eligibility and the scope matches the approval, run the apply step once with the same protected settings.

```sh
npm run staff:quotes-admin -- --apply < "$OPERATOR_KEY_FILE"
```

The transaction checks eligibility again, enforces row-level security as `qos_app`, locks the pending request and staff user, and writes the decision, membership, branch scopes and operator audit together. It refuses a changed branch set, an active membership in another business, an existing Quotes membership, an unverified or linked account, or a replay. If the result is uncertain, inspect the decision and audit before retrying. An already approved request cannot be applied again.

## Acceptance and removal

- Confirm one active administrator membership in Quotes. Check HBZ Stadium, HCT Academic City and Al Ain Zoo, and confirm another tenant is denied. Administrator access is tenant-wide and includes staff management and publishing. New branches may become visible later.
- Match the request ID to one `staff.access_request.approve` audit event with actor class `operator` and decision version 2. Keep personal details, request IDs and authentication material out of shared tickets.
- Remove the one-use job inputs. The 24-hour window limits approval, not membership duration. To remove the membership, a different authorized Quotes administrator must use the normal revocation flow. Confirm access is denied afterward.
- Keep credential rotation and sandbox refunds as separate operations. Neither is performed by this command.
