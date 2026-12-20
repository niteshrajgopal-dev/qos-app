import os
import re
import subprocess
import sys

APPS = {"api":"qos-api","video-worker":"qos-video-worker","ai-worker":"qos-ai-worker"}


def affected(paths):
    selected = set()
    for path in paths:
        if path.startswith(("docs/", ".github/", "tests/", "test/")) or path.endswith((".md", ".test.ts", ".test.tsx", ".spec.ts")):
            continue
        if re.search(r"(^|/)(migrations?|drizzle)(/|$)|\.sql$", path, re.I):
            raise ValueError("Migration detected. Apply separately and confirm via manual deployment.")
        if path.startswith(("src/components/", "src/app/", "public/", "src/styles/")):
            selected.add("api")  # Next.js serves the admin UI and API together.
            continue
        if path in ("scripts/video-worker.ts", "scripts/ai-worker.ts"):
            selected.add(path[8:-3])
            continue
        selected.update(APPS)
    return [app for app in APPS if app in selected]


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
    base = os.environ["BASE"]
    if not re.fullmatch("[0-9a-f]{40}", base):
        raise ValueError("Missing baseline")
    files = subprocess.check_output(["git", "diff", "--no-renames", "--name-only", "-z", base, "HEAD"]).decode().split("\0")
    targets = affected(filter(None, files))
    return ("deploy", targets) if targets else ("verify", list(APPS))


if __name__ == "__main__":
    if sys.argv[1:] == ["test"]:
        assert affected([".github/workflows/development.yml", "docs/intro.md"]) == []
        assert affected(["package-lock.json"]) == list(APPS)
        try:
            affected(["src/main.ts", "sql/migrations/0001.sql"])
        except ValueError:
            pass
        else:
            raise AssertionError("Migration bypass")
        assert affected(["src/components/portal/example.tsx"]) == ["api"]
        assert affected(["scripts/ai-worker.ts"]) == ["ai-worker"]
    else:
        mode, targets = plan()
        print("mode=" + mode)
        print("targets=" + " ".join(targets))
