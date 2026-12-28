# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import io
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from local_retrieval import Stack, exchanges, isolated_stack, require_space, score, summary


class LocalRetrievalTest(unittest.TestCase):
    @patch.dict(os.environ, MEMRO_LOCAL_IMAGE="fixture")
    def test_cleanup_failure_keeps_private_files(self):
        with tempfile.TemporaryDirectory() as parent:
            root = Path(parent) / "private"
            with patch("tempfile.mkdtemp", return_value=str(root)), patch.object(Stack, "start"), \
                    patch.object(Stack, "run", side_effect=RuntimeError("offline")), \
                    patch("sys.stderr", new_callable=io.StringIO) as errors:
                with self.assertRaisesRegex(RuntimeError, "offline"):
                    with isolated_stack("cli") as stack:
                        stack.dir.mkdir(parents=True)
                        (stack.dir / "compose.json").write_text("private-value")
                        (stack.dir / "settings.json").write_text('{"project":"memro-0123456789abcdef"}')
                self.assertTrue((stack.dir / "settings.json").exists())
                self.assertEqual((stack.dir / "compose.json").read_text(), "private-value")
                self.assertIn(str(root), errors.getvalue())
                self.assertNotIn("private-value", errors.getvalue())

    @patch.dict(os.environ, MEMRO_LOCAL_IMAGE="fixture")
    def test_partial_start_cleans_up_after_successful_down(self):
        with patch.object(Stack, "start", side_effect=RuntimeError("startup")), \
                patch.object(Stack, "close", autospec=True) as close:
            with self.assertRaisesRegex(RuntimeError, "startup"):
                with isolated_stack("cli"):
                    self.fail("startup failed")
            close.assert_called_once()
            self.assertFalse(close.call_args.args[0].home.exists())

    def test_answer_in_assistant_marks_each_piece(self):
        q = {"question_id": "one", "haystack_session_ids": ["a", "b"],
             "haystack_dates": ["2025/06/12 (Thu) 12:05", "2025/06/13 (Fri) 12:05"],
             "haystack_sessions": [[{"role": "user", "content": "question"},
                                    {"role": "assistant", "content": "α" * 9500, "has_answer": True}],
                                   [{"role": "assistant", "content": "other"}]]}
        pairs = list(exchanges(q))
        self.assertEqual([marked for _, marked in pairs], [True, True, False])
        self.assertEqual(pairs[0][0]["session_id"], pairs[1][0]["session_id"])
        self.assertNotEqual(pairs[0][0]["session_id"], pairs[2][0]["session_id"])
        self.assertEqual(pairs[0][0]["event_date"], "2025-06-12T12:05:00Z")
        self.assertEqual(len(pairs[0][0]["content"]), 9500)
        self.assertEqual("".join(item["content"] for item, _ in pairs[:2]),
                         "User: question\nAssistant: " + "α" * 9500)

    def test_duplicate_evidence_and_hit_are_distinct(self):
        result = score({"a", "b"}, [{"content": "a"}] * 10 + [{"content": "b"}])
        self.assertEqual(result["recall@10"], 0.5)
        self.assertEqual(result["hit@10"], 1)
        self.assertEqual(result["characters"], 10)

    def test_summary_uses_nearest_rank_and_macro_recall(self):
        rows = []
        for x in (1, 2, 3, 4):
            metrics = score({"a"}, [{"content": "a" if x == 1 else "b"}])
            metrics.update(first_ms=x, repeat_ms=x/2, scored_vectors=1)
            rows.append({"keyword": metrics, "hybrid": metrics, "saved": 1, "vectors": 1})
        self.assertNotIn("db_deadlocks_total", summary(rows))
        for row, count in zip(rows, [0, 1, 1, 2]):
            row["db_deadlocks_total"] = count
        self.assertEqual(summary(rows)["db_deadlocks_total"], 2)
        result = summary(rows)["hybrid"]
        self.assertEqual(result["first_ms"], {"p50": 2, "p95": 4, "p99": 4})
        self.assertEqual(result["recall@10"], 0.25)

    @patch("local_retrieval.shutil.disk_usage")
    def test_disk_guard(self, usage):
        usage.return_value.free = 4 * 1024**3
        require_space(".")
        with self.assertRaisesRegex(RuntimeError, "GiB"):
            require_space(".", 5)

    def test_fallback_cannot_be_scored_as_hybrid(self):
        with self.assertRaisesRegex(ValueError, "vector scores"):
            summary([{"saved": 1, "vectors": 1, "hybrid": {"scored_vectors": 0}}])

    def test_incomplete_coverage_cannot_be_scored_as_hybrid(self):
        with self.assertRaisesRegex(ValueError, "coverage"):
            summary([{"saved": 32, "vectors": 31}])


if __name__ == "__main__":
    unittest.main()
