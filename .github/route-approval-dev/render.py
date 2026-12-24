"""Render one disabled Development Container App for review. No Azure writes."""
import json
import re
import sys

GROUP = "/subscriptions/164f1f74-6340-4704-ab96-3224a3552606/resourceGroups/rg-qos-dev-core"
REGISTRY = "qosdevacr.azurecr.io"
APP = "ca-qos-dev-route-approval"


def render(digest):
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest) or digest == "sha256:" + "0" * 64:
        raise ValueError("Supply the published route approval image digest")
    # Dedicated repository pull identity must exist before provisioning.
    identity = GROUP + "/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-qos-dev-approval-pull"
    container = {
        "name": "approval",
        "image": f"{REGISTRY}/qos-route-approval@{digest}",
        "command": ["node", "standby.mjs"],
        "resources": {"cpu": 0.25, "memory": "0.5Gi"},
        "probes": [
            {"type": kind, "httpGet": {"path": "/healthz", "port": 8080},
             "periodSeconds": 10, "failureThreshold": 3}
            for kind in ("Readiness", "Liveness")
        ],
    }
    return {
        "type": "Microsoft.App/containerApps",
        "name": APP,
        "location": "uaenorth",
        "identity": {"type": "UserAssigned", "userAssignedIdentities": {identity: {}}},
        "properties": {
            "managedEnvironmentId": GROUP + "/providers/Microsoft.App/managedEnvironments/cae-qos-dev",
            "configuration": {
                "activeRevisionsMode": "Single",
                "ingress": {"external": False, "targetPort": 8080, "allowInsecure": False},
                "registries": [{"server": REGISTRY, "identity": identity}],
            },
            "template": {"containers": [container], "scale": {"minReplicas": 0, "maxReplicas": 1}},
        },
    }


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 render.py sha256:<64 lowercase hex digits>")
    print(json.dumps(render(sys.argv[1]), indent=2))
