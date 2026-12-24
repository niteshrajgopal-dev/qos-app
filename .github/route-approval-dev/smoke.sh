#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
dir=.github/route-approval-dev
python3 "$dir/test_render.py"
echo 'b913c94a927c78b77665d7f0e6c4634c60c6251eabf70aff048bb25fa7e11ff4  drizzle/0071_payment_route_operator.sql' | sha256sum --check
docker build -f "$dir/Dockerfile" -t qos-approval-check .
image=$(docker image inspect qos-approval-check --format '{{.Id}}')
test "$(docker image inspect "$image" --format '{{.Config.User}}')" = node
# Exercise the real packaged broker. Missing modules must fail this check.
status=0
result=$(docker run --rm --network none "$image" node dist/route-approval-server.cjs 2>&1) || status=$?
test "$status" = 1
test "$result" = 'Route approval service is disabled or misconfigured.'
id=$(docker run --rm --detach --network none --read-only "$image")
trap 'docker stop "$id" >/dev/null || true' EXIT
docker exec "$id" node -e '
const assert = require("node:assert/strict");
(async () => {
  for (const [method,path,status] of [["GET","/healthz",200],["POST","/v1/route-approvals",503],["GET","/ready",503]]) {
    const r = await fetch("http://127.0.0.1:8080"+path,{method});
    assert.equal(r.status,status);
    assert.deepEqual(await r.json(),{status:"disabled"});
  }
})().catch(e=>{console.error(e);process.exitCode=1})'
