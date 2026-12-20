"""Update just the image in a single-container, single-revision Development app."""
import json
import os
import re
import subprocess
import tempfile
import time
from release_plan import APPS

ROOT = "/subscriptions/164f1f74-6340-4704-ab96-3224a3552606/resourceGroups/rg-qos-dev-core/providers/Microsoft.App/containerApps/"
PREFIX = "ca-qos-dev-"
REGISTRY = "qosdevacr.azurecr.io"
DIGEST = r"sha256:[a-f0-9]{64}"


def arm(path, patch=None):
    cmd = ["az", "rest", "--only-show-errors", "--url",
           "https://management.azure.com" + ROOT + path + "?api-version=2025-01-01"]
    if patch is None:
        return json.loads(subprocess.check_output(cmd, timeout=60))["properties"]
    with tempfile.NamedTemporaryFile(mode="w") as payload:
        json.dump({"properties": {"template": patch}}, payload)
        payload.flush()
        subprocess.run(cmd + ["--method", "patch", "--body", "@" + payload.name,
                              "--headers", "Content-Type=application/json", "-o", "none"],
                       check=True, timeout=120, stderr=subprocess.DEVNULL)


def record(message):
    print(message, flush=True)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as log:
        print(message + "\n", file=log)


def single(props):
    containers = props["template"]["containers"]
    if len(containers) != 1:
        raise ValueError("Expected exactly one container")
    return containers[0]


def checked(image, repo):
    if not re.fullmatch(re.escape(repo) + "@" + DIGEST, image):
        raise ValueError("Expected a digest in the app's Development repository")
    return image


def healthy(app, revision, image):
    live = arm(app)
    if live["latestReadyRevisionName"] != revision or single(live)["image"] != image:
        return False
    rev = arm(app + "/revisions/" + revision)
    return (rev["active"] and rev["healthState"] == "Healthy"
            and rev["provisioningState"] == "Provisioned"
            and single(rev)["image"] == image
            and (not live["configuration"].get("ingress") or rev.get("trafficWeight") == 100))


def switch(app, container, image, suffix):
    arm(app, {"revisionSuffix": suffix, "containers": [dict(container, image=image)]})
    revision = app + "--" + suffix
    for _ in range(36):
        time.sleep(8)
        if healthy(app, revision, image):
            record(f"Healthy: {revision} at {image}")
            return
    raise RuntimeError(f"{revision} failed readiness")


def snapshot(target):
    app = PREFIX + target
    repo = REGISTRY + "/" + APPS[target]
    live = arm(app)
    previous = live["latestReadyRevisionName"]
    container = single(live)
    old = container["image"]
    if (live["configuration"]["activeRevisionsMode"] != "Single"
            or live["latestRevisionName"] != previous or not healthy(app, previous, old)):
        raise RuntimeError(f"{app} has no stable baseline")
    record(f"Baseline: {previous} at {old}")
    if not old.startswith((repo + "@", repo + ":")):
        raise ValueError("Unexpected source repository")
    return app, repo, previous, container


def release():
    env = os.environ
    if env["GITHUB_REF"] != "refs/heads/main" or env["GITHUB_REPOSITORY"] != "niteshrajgopal-dev/qos-app":
        raise ValueError("Wrong repository or branch")
    targets = env["TARGETS"].split()
    mode = env["MODE"]
    if not targets or not set(targets) <= APPS.keys() or mode not in ("deploy", "verify", "rollback"):
        raise ValueError("Invalid plan")
    suffix = "g" + env["GITHUB_RUN_ID"] + "a" + env["GITHUB_RUN_ATTEMPT"]
    images = json.loads(env.get("IMAGES") or "{}")
    changes = []
    for target in targets:
        app, repo, previous, container = snapshot(target)
        if mode == "verify":
            continue
        old = container["image"]
        if "@" not in old:
            # Initial worker releases predate digest pinning.
            if target not in ("video-worker", "ai-worker"):
                raise ValueError("Unpinned baseline")
            record(f"Legacy rollback uses the existing worker tag {old}")
        else:
            checked(old, repo)
        if mode == "rollback":
            revision = env["REVISION"]
            if len(targets) != 1 or not re.fullmatch(app + r"--[a-z0-9-]+", revision):
                raise ValueError("Use a prior revision of the selected app")
            prior = arm(app + "/revisions/" + revision)
            if prior["provisioningState"] != "Provisioned":
                raise ValueError("Revision was not provisioned")
            image = single(prior)["image"]
        else:
            image = images[APPS[target]]
        changes.append((app, previous, container, checked(image, repo)))
    changed = []
    try:
        for app, previous, container, image in changes:
            if arm(app)["latestRevisionName"] != previous:
                raise RuntimeError("Concurrent deployment detected")
            changed.append((app, previous, container))
            switch(app, container, image, suffix)
    except Exception:
        for app, previous, container in reversed(changed):
            try:
                latest = arm(app)["latestRevisionName"]
                if latest == app + "--" + suffix:
                    switch(app, container, container["image"], suffix + "r")
                elif latest != previous or not healthy(app, previous, container["image"]):
                    raise RuntimeError("Check revision state")
                record(f"Restored {app}")
            except Exception:
                record(f"URGENT: inspect {app} manually. Prior revision {previous}.")
        raise


if __name__ == "__main__":
    release()
