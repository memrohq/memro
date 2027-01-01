# Copyright 2027 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import contextlib
import io
import json
import subprocess
import unittest
from unittest.mock import patch

import postgres


class Drill(unittest.TestCase):
    def setUp(self):
        self.sql, self.files = postgres.migrations()
        self.snapshot = {"counts": [2, 2, 4, 5], "migrations": self.files,
                         "indexes": [["public", "memory_embeddings", name, "definition"]
                                     for name in postgres.REQUIRED_INDEXES],
                         "records": list(range(5)), "foreign_key": True,
                         "nearest": ["cart", "refund", "ledger", "other", "cart"]}

    def test_all_migrations_are_applied_once_in_order(self):
        self.assertTrue(self.files)
        self.assertEqual(self.files, sorted(f.name for f in postgres.SCHEMA.glob("*.sql")))
        self.assertEqual(self.sql.count("INSERT INTO schema_migrations(version, name)"), len(self.files))

    def test_empty_or_incomplete_evidence_fails(self):
        for field, bad in [("counts", [2, 2, 4, 4]), ("migrations", self.files[:-1]),
                           ("nearest", ["other"] * 5), ("records", []), ("foreign_key", False)]:
            with self.subTest(field=field), self.assertRaises(ValueError):
                postgres.validate({**self.snapshot, field: bad}, self.files)

    def test_rejects_host_and_database_arguments(self):
        with patch("postgres.subprocess.run") as mock:
            for value in ["", "postgres://example/db", "--help", "production"]:
                with self.assertRaises(ValueError):
                    postgres.run(value)
            mock.assert_not_called()

    def test_missing_lookup_or_vector_index_fails_with_all_rows_intact(self):
        for name in postgres.REQUIRED_INDEXES:
            remaining = [row for row in self.snapshot["indexes"] if row[2] != name]
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, name):
                postgres.validate({**self.snapshot, "indexes": remaining}, self.files)

    def test_requires_restored_data_to_match_and_uses_no_cleanup_command(self):
        service = "a" * 64
        archive = b"PGDMP-test"
        commands = []
        restored = dict(self.snapshot)

        def fake(cmd, *, input, stdout, check, timeout):
            self.assertEqual(cmd[:4], ["docker", "exec", "-i", service])
            self.assertTrue(check)
            self.assertNotIn("--clean", cmd)
            commands.append(cmd[4])
            data = b""
            if cmd[4] == "pg_dump":
                self.assertEqual(cmd[-1], postgres.SOURCE)
                data = archive
            if cmd[4] == "pg_restore":
                self.assertEqual(input, archive)
                if "--list" not in cmd:
                    self.assertEqual(cmd[-1], postgres.RESTORED)
                    self.assertIn("--exit-on-error", cmd)
            if cmd[4] == "psql" and b"WITH probes" in input:
                current = restored if cmd[-1] == postgres.RESTORED else self.snapshot
                if b"DROP INDEX" in input:
                    self.assertEqual(cmd[-1], postgres.SOURCE)
                    self.assertTrue(input.endswith(b"ROLLBACK;"))
                    current = {**current, "indexes": [row for row in current["indexes"]
                               if f"DROP INDEX public.{row[2]};".encode() not in input]}
                data = json.dumps(current).encode()
            return subprocess.CompletedProcess(cmd, 0, data)

        with patch("postgres.subprocess.run", side_effect=fake), contextlib.redirect_stdout(io.StringIO()):
            postgres.run(service)
            self.assertEqual(commands.count("createdb"), 2)
            self.assertEqual(commands.count("pg_restore"), 2)
            restored["records"] = [0, 1, 2, 3, 99]
            with self.assertRaisesRegex(ValueError, "differ"):
                postgres.run(service)
            restored.update(self.snapshot)
            restored["indexes"] = [[*row[:3], "altered"] for row in self.snapshot["indexes"]]
            with self.assertRaisesRegex(ValueError, "index definitions differ"):
                postgres.run(service)
