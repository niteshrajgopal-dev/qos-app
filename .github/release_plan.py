import json
import os
import re
import subprocess

APPS = {"api":"qos-api","video-worker":"qos-video-worker","ai-worker":"qos-ai-worker"}


def migration(path):
    return bool(re.search(r"(^|/)(migrations?|drizzle)(/|$)|\.sql$", path, re.I))


def affected(paths):
    selected = set()
    for path in paths:
        if path.startswith(("docs/", ".github/", "tests/", "test/")) or path.endswith((".md", ".test.ts", ".test.tsx", ".spec.ts")):
            continue
        if migration(path):
            continue  # Schema checked separately against the newest confirmed deployment.
        if path.startswith(("src/components/", "src/app/", "public/", "src/styles/")):
            selected.add("api")  # Next.js serves the admin UI and API together.
            continue
        if path in ("scripts/video-worker.ts", "scripts/ai-worker.ts"):
            selected.add(path[8:-3])
            continue
        selected.update(APPS)
    return [app for app in APPS if app in selected]


def api(path):
    url = f"repos/{os.environ['GITHUB_REPOSITORY']}/actions/{path}"
    return json.loads(subprocess.check_output(["gh", "api", url]))


def released(run):
    # A successful planning-only push is not a deployment.
    jobs = api(f"runs/{int(run['id'])}/jobs")["jobs"]
    return any(j["name"] == "release" and j["conclusion"] == "success" for j in jobs)


def baselines(runs, did_release=released):
    # Newest first. A confirmed manual deployment advances the shared
    # schema checkpoint, but advances only its own application baseline.
    bases = {}
    schema = None
    for run in runs:
        if run["head_branch"] != "main" or run["conclusion"] != "success":
            continue
        if run["event"] == "workflow_dispatch":
            match = re.fullmatch(r"Development deploy (all|api|video-worker|ai-worker)", run["display_title"])
            if not match:
                continue
            target = match[1]
        elif run["event"] == "push":
            target = "all"
        else:
            continue
        if not did_release(run):
            continue
        sha = run["head_sha"]
        schema = schema or sha
        for app in APPS if target == "all" else [target]:
            bases.setdefault(app, sha)
        if len(bases) == len(APPS):
            return schema, bases
    raise ValueError("Incomplete release history. Check migrations and deploy all manually.")


def changed(base):
    if not re.fullmatch("[0-9a-f]{40}", base):
        raise ValueError("Invalid baseline")
    subprocess.run(["git", "merge-base", "--is-ancestor", base, "HEAD"], check=True)
    data = subprocess.check_output(["git", "diff", "--no-renames", "--name-only", "-z", base, "HEAD"])
    return list(filter(None, os.fsdecode(data).split("\0")))


def push_plan(schema, bases, diff=changed):
    recent = diff(schema)
    if any(map(migration, recent)):
        raise ValueError("Migration detected. Apply separately and confirm via manual deployment.")
    # Workflow, documentation and test-only merges must not roll out older
    # worker changes. The PR still runs the complete integration suite.
    # It cannot become a baseline because there is no successful release job.
    if not affected(recent):
        return "none", []
    pending = {base: affected(diff(base)) for base in set(bases.values())}
    targets = [app for app in APPS if app in pending[bases[app]]]
    return ("deploy", targets) if targets else ("verify", list(APPS))


def plan():
    event = os.environ["GITHUB_EVENT_NAME"]
    if event == "workflow_dispatch":
        target = os.environ["TARGET"]
        mode = os.environ["MODE"]
        if mode not in ("verify", "deploy", "rollback") or target not in ["all", *APPS]:
            raise ValueError("Unknown target or mode")
        if mode == "rollback" and target == "all":
            raise ValueError("Select one app and its previous revision")
        return mode, list(APPS) if target == "all" else [target]
    if event != "push":
        raise ValueError("Unexpected trigger")
    runs = api("workflows/development.yml/runs?branch=main&status=success&per_page=100")
    return push_plan(*baselines(runs["workflow_runs"]))


if __name__ == "__main__":
    mode, targets = plan()
    print("mode=" + mode)
    print("targets=" + " ".join(targets))
