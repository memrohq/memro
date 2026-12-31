# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

import check


class PullRequest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.home = Path(root.name)
        self.repo = self.home / "repo"
        self.repo.mkdir()
        self.env = dict(HOME=str(self.home), PATH=os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1",
                        GITHUB_EVENT_NAME="pull_request", GITHUB_REPOSITORY="owner/project")
        self.now = int(time.time())
        self.git("init", "-q", "-b", "base")
        (self.repo / ".memro").mkdir()
        (self.repo / check.RULES).write_text("- Never use `eval`, prefer `safe`\n- Avoid moment\n")
        (self.repo / "before").write_text("eval(old)\n")
        self.base = self.commit()
        self.git("checkout", "-qb", "proposal")

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "user.email=test@example.invalid",
            "-c", "user.name=fixture", "-c", "core.hooksPath=/dev/null", *args],
            cwd=self.repo, env=self.env, stderr=subprocess.DEVNULL).decode().strip()

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "test")
        return self.git("rev-parse", "HEAD")

    def merge(self):
        head = self.commit()
        self.git("checkout", "-q", "base")
        self.git("merge", "-q", "--no-ff", "--no-edit", head)
        event = self.home / "event.json"
        event.write_text(json.dumps({"pull_request": {"base": {"sha": self.base}, "head": {"sha": head}}}))
        self.env.update(GITHUB_EVENT_PATH=str(event), GITHUB_SHA=self.git("rev-parse", "HEAD"))

    def run_action(self, claims):
        self.env["MEMRO_SNAPSHOT"] = json.dumps(dict(repository="owner/project", as_of=self.now, claims=claims))
        return subprocess.run([sys.executable, "-I", str(Path(check.__file__).resolve()),
                              str(self.repo), os.environ["MEMRO_PR_BINARY"]],
                              cwd=self.home, env=self.env, text=True, capture_output=True)

    def test_base_policy_and_only_added_lines(self):
        (self.repo / check.RULES).unlink()
        (self.repo / "before").write_text("safe(evaluate())\n")
        self.merge()
        (self.repo / "before").write_text("eval(uncommitted)\n")
        result = self.run_action([])
        self.assertEqual(result.returncode, 0, result)

    def test_bans_and_paths(self):
        (self.repo / check.RULES).write_text("- Use eval\n")
        (self.repo / "before").rename(self.repo / "after")
        (self.repo / "odd\n::warning::").write_text("++eval(input)\nmoment()\n")
        self.merge()
        result = self.run_action([dict(path="before", expires=self.now+120),
                                  dict(path="after", expires=self.now-1)])
        self.assertEqual(result.returncode, 1, result)
        self.assertIn('"before" — active claim overlap', result.stdout)
        self.assertNotIn('"after" — active claim overlap', result.stdout)
        self.assertIn("rules.md line 1", result.stdout)
        self.assertIn("rules.md line 2", result.stdout)
        self.assertNotIn("::warning::", result.stdout)

    def test_sparse_two_parent_checkout(self):
        (self.repo / "src").mkdir()
        (self.repo / "src" / "code").write_text("safe()")
        self.merge()
        original = self.repo
        self.repo = self.home / "read-only-input"
        self.repo.mkdir()
        self.git("init", "-q")
        self.git("sparse-checkout", "set", "--no-cone", "!/*")
        self.git("fetch", "-q", "--depth=2", original.as_uri(), self.env["GITHUB_SHA"])
        self.git("checkout", "-q", "--detach", "FETCH_HEAD")
        self.assertFalse((self.repo / "src" / "code").exists())
        result = self.run_action([dict(path="src", expires=self.now+120)])
        self.assertEqual(result.returncode, 1, result)
        self.assertIn("active claim overlap", result.stdout)
        self.assertIn("2 literal bans", result.stdout)

    def test_event_and_parent_guards(self):
        (self.repo / "before").unlink()
        self.merge()
        self.env["GITHUB_EVENT_NAME"] = "push"
        self.assertEqual(self.run_action([]).returncode, 2)
        self.env.update(GITHUB_EVENT_NAME="pull_request", GITHUB_SHA=self.base)
        self.assertEqual(self.run_action([]).returncode, 2)

    def test_claim_input_fails_closed(self):
        valid = dict(repository="owner/project", as_of=self.now, claims=[])
        for change in [dict(repository="other"), dict(as_of=self.now-301), dict(as_of=self.now+10),
                       dict(claims=[dict(path="../other", expires=2)]), dict(claims=[{}])]:
            with self.assertRaises(ValueError):
                check.holds(json.dumps(valid | change), "owner/project", self.now)
        with self.assertRaises(ValueError):
            check.holds("", "owner/project", self.now)


if __name__ == "__main__":
    unittest.main()
