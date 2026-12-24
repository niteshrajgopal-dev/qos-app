# QOS-259 Development standby

This package stages the private approval service in a disabled state. It has no
publish or deploy step. The existing QOS API and worker release targets exclude
this directory. Leave the normal migration safeguard intact.

## Database evidence, 24 December 2026

The Development catalog in qos_db matched the 0071 function body SHA-256
`14375c94e4a9dee6130054ff192da6eb2a9ba844567e9a2c73056f13fb0a93f6`.
The operator table has forced tenant RLS, the tenant and store foreign key and
the three-part login key. The function is SECURITY DEFINER with search_path
restricted to pg_catalog. Neither object had non-owner grants. The read-only
worker has no migration ledger access. The original committed ledger check is
recorded in [QOS-258](https://linear.app/qosapp/issue/QOS-258) under execution
`job-qos-dev-0071-b87e6331-wmtd5mx`. Do not rerun migration 0071.

## Build and review

From the repository root, run `bash .github/route-approval-dev/smoke.sh` on a
disposable Docker host. It checks the SQL file hash, runs the renderer tests,
builds the image, verifies the real broker fails closed and tests standby on
loopback with no external network. A successful health check only confirms
the disabled listener is alive.

After separate release authorization, publish the tested image to
`qosdevacr.azurecr.io/qos-route-approval` using an immutable release tag.
Verify the registry digest against the published image and render the private
Container App definition with that digest.

```sh
python3 .github/route-approval-dev/render.py "$DIGEST" > approval-dev.json
```

The output is a proposed Container App definition for review. Before applying,
verify the QOS Development subscription and resource group in render.py, ensure
the app name is unused, and verify that the proposed pull identity exists
with only the required image read permission. Stop if any prerequisite fails.
No identity, grant, registry push or Azure change is made by the renderer.
Use a separate reviewed provisioning step with the rendered JSON as YAML
input to Azure Container Apps. Never pass a database connection string.
Verify the deployed digest, internal ingress, single container, lack of
secrets, and disabled responses from inside cae-qos-dev. Stop the dedicated
app if any check fails. Preserve existing routes, workers and Studio settings.

## Activation remains separate

Internal ingress limits access to this Container Apps environment. Payments
Studio runs separately. Validate an approved private path from Studio to the
broker and from the broker to Payments Admin and PostgreSQL before activation.
Do not expose public ingress. Verify delegated PostgreSQL login, individual
operator rights and tenant mappings, the independent administrator, scoped
publication reads, secret references and the exact publication check in
[the service contract](../../docs/payment-route-approval-service.md).
Standby never imports the broker. Activation requires a separately reviewed
revision with the broker command and protected settings. Roll back by disabling
Studio approval settings and restoring the reviewed standby digest and command
without the activation environment or credentials.
