# Copyright 2027 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Rehearse pg_dump and pg_restore with synthetic rows inside one CI service.

No database URLs, account keys or backup files are accepted. The fresh runner
disposes of the service and the in-memory archive at the end of the job.
"""

import json
import os
from pathlib import Path
import re
import subprocess
import time

HERE = Path(__file__).resolve().parent
SCHEMA = HERE.parents[1] / "server" / "migrations"
SOURCE = "drill_source"
RESTORED = "drill_restored"
REQUIRED_INDEXES = ("idx_memory_embeddings_agent", "drill_embedding_hnsw")
CREATE_HISTORY = """
CREATE TABLE schema_migrations (
    version bigint PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
);
"""


def migrations():
    files = sorted(SCHEMA.glob("*.sql"))
    if not files:
        raise ValueError("Missing schema migrations")
    history = {}
    statements = [CREATE_HISTORY]
    for file in files:
        match = re.fullmatch(r"(\d+)_\w+\.sql", file.name)
        if not match or int(match[1]) in history:
            raise ValueError("Invalid or duplicate migration version")
        version = int(match[1])
        history[version] = file.name
        statements.extend([
            "BEGIN;", file.read_text(encoding="utf-8"),
            f"INSERT INTO schema_migrations(version, name) VALUES ({version}, '{file.name}');",
            "COMMIT;",
        ])
    return "\n".join(statements), list(history.values())


def validate(snapshot, files):
    if snapshot["migrations"] != files:
        raise ValueError("Incomplete migration history")
    if snapshot["counts"] != [2, 2, 4, 5]:
        raise ValueError("Incorrect tenant, agent, memory or embedding count")
    if snapshot["nearest"] != ["cart", "refund", "ledger", "other", "cart"]:
        raise ValueError("Unexpected vector result for tenant or model")
    if not snapshot["foreign_key"]:
        raise ValueError("Missing memory tenant constraint")
    if len(snapshot["records"]) != 5:
        raise ValueError("Missing memory or vector contents")
    names = {name for schema, table, name, _ in snapshot["indexes"] or []
             if (schema, table) == ("public", "memory_embeddings")}
    for name in REQUIRED_INDEXES:
        if name not in names:
            raise ValueError(f"Missing embedding index {name}")


def run(container):
    if not re.fullmatch(r"[0-9a-f]{64}", container):
        raise ValueError("Expected the CI service container ID")

    def execute(*args, payload=b""):
        return subprocess.run(
            ["docker", "exec", "-i", container, *args], input=payload,
            stdout=subprocess.PIPE, check=True, timeout=180,
        ).stdout

    def sql(database, text):
        return execute("psql", "-X", "-qAtw", "-v", "ON_ERROR_STOP=1", "-U", "memro",
                       "-d", database, payload=text.encode())

    schema, files = migrations()
    seed = (HERE / "seed.sql").read_text(encoding="utf-8")
    check = (HERE / "check.sql").read_text(encoding="utf-8")
    # Fail if either database already exists. Never clean or drop a database.
    for name in (SOURCE, RESTORED):
        execute("createdb", "-w", "-U", "memro", "-T", "template0", name)
    sql(SOURCE, schema)
    sql(SOURCE, seed)
    before = json.loads(sql(SOURCE, check))
    validate(before, files)
    # Prove that successful queries alone cannot hide a missing index.
    # Each negative control is rolled back inside the fresh fixture database.
    for name in REQUIRED_INDEXES:
        altered = json.loads(sql(SOURCE, f"BEGIN; DROP INDEX public.{name};\n{check}\nROLLBACK;"))
        try:
            validate(altered, files)
        except ValueError as error:
            if str(error) != f"Missing embedding index {name}":
                raise
        else:
            raise ValueError(f"Failed to detect removal of {name}")
    if json.loads(sql(SOURCE, check)) != before:
        raise ValueError("Fixture changed during negative controls")
    archive = execute("pg_dump", "-w", "-U", "memro", "-Fc", SOURCE)
    if not archive.startswith(b"PGDMP"):
        raise ValueError("Missing custom-format archive")
    execute("pg_restore", "--list", payload=archive)
    start = time.monotonic()
    execute("pg_restore", "-w", "-U", "memro", "--exit-on-error", "--single-transaction",
            "-d", RESTORED, payload=archive)
    after = json.loads(sql(RESTORED, check))
    validate(after, files)
    if after["indexes"] != before["indexes"]:
        raise ValueError("Restored index definitions differ from the source")
    if after != before:
        raise ValueError("Restored memories, metadata or vectors differ from the source")
    print(json.dumps({"migrations": len(files), "counts": after["counts"],
                      "verified_indexes": len(after["indexes"]),
                      "verified_queries": len(after["nearest"]), "archive_bytes": len(archive),
                      "restore_and_verify_seconds": round(time.monotonic() - start, 3)}))


if __name__ == "__main__":
    run(os.environ.get("DRILL_CONTAINER", ""))
