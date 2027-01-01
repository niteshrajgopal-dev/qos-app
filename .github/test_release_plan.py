import os
import unittest
from unittest.mock import patch

from release_plan import APPS, affected, baselines, plan, push_plan


def run(sha, target="all", event="workflow_dispatch", result="success"):
    return dict(head_sha=sha, head_branch="main", event=event, conclusion=result,
                display_title="Development deploy " + target)


class TestRelease(unittest.TestCase):
    def setUp(self):
        self.runs = [run("new", "api"), run("old")]
        self.schema, self.bases = baselines(self.runs, lambda r: True)

    def check_paths(self, recent, older=()):
        paths = {"new": recent, "old": [*older, *recent]}
        return push_plan(self.schema, self.bases, paths.__getitem__)

    def test_partial(self):
        self.assertEqual(self.schema, "new")
        self.assertEqual(self.bases, {"api": "new", "video-worker": "old", "ai-worker": "old"})

    def test_schema_confirmed_but_workers_pending(self):
        old = ["drizzle/0071.sql", "drizzle/meta/_journal.json", "package-lock.json"]
        self.assertEqual(self.check_paths([".github/workflows/ci.yml"], old), ("none", []))
        self.assertEqual(self.check_paths(["scripts/video-worker.ts"], old),
                         ("deploy", ["video-worker", "ai-worker"]))

    def test_tests_never_trigger_backlogged_workers(self):
        old = ["drizzle/0071.sql", "package-lock.json"]
        tests = ["src/lib/payments-service/payments-pilot.test.ts", ".github/release_plan.py"]
        self.assertEqual(self.check_paths(tests, old), ("none", []))
        self.assertEqual(self.check_paths([*tests, "src/app/page.tsx"], old),
                         ("deploy", list(APPS)))
        with self.assertRaisesRegex(ValueError, "Migration"):
            self.check_paths([*tests, "drizzle/0072.sql"], old)

    def test_block_new_migrations(self):
        for path in ["drizzle/meta/foo.json", "migration/x", "migrations/X.SQL", "new.sql"]:
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "Migration"):
                self.check_paths(["src/app/x.ts", path])

    def test_failed_skipped_and_verification(self):
        for title in ["Development verify all", "Development rollback api", "Development deploy unexpected"]:
            skipped = [run("noop", event="push"), run("bad", result="failure"),
                       dict(run("check"), display_title=title), run("pr", event="pull_request")]
            self.assertEqual(baselines(skipped + self.runs, lambda r: r["head_sha"] != "noop"),
                             (self.schema, self.bases))

    def test_complete_push(self):
        self.assertEqual(baselines([run("ok", event="push")], lambda r: True),
                         ("ok", dict.fromkeys(APPS, "ok")))

    def test_missing_history(self):
        with self.assertRaises(ValueError):
            baselines(self.runs[:1], lambda r: True)

    def test_scope(self):
        self.assertEqual(affected(["docs/intro.md", ".github/a.py"]), [])
        self.assertEqual(affected(["package-lock.json"]), list(APPS))
        self.assertEqual(affected(["src/components/example.tsx"]), ["api"])
        self.assertEqual(affected(["scripts/ai-worker.ts"]), ["ai-worker"])
        self.assertEqual(self.check_paths(["src/a.test.ts"]), ("none", []))

    def test_manual(self):
        with patch.dict(os.environ, GITHUB_EVENT_NAME="workflow_dispatch", MODE="rollback", TARGET="all"):
            with self.assertRaises(ValueError):
                plan()
            os.environ["TARGET"] = "api"
            self.assertEqual(plan(), ("rollback", ["api"]))


if __name__ == "__main__":
    unittest.main()
