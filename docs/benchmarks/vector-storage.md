# Exact vector reads and PostgreSQL row storage

A 512-dimensional float32 vector uses just over 2 KiB. PostgreSQL can store
it outside the main row in a TOAST table. Fetching those values for an
exact distance scan adds work. This benchmark compares the PostgreSQL default
with a 3,000-byte TOAST target on freshly inserted rows.

## Reproduce

Use a disposable PostgreSQL database with pgvector. The test harness creates
and drops a package database. Its setup role needs permission to create
databases, install extensions, create a temporary reader role and switch to
that role. Set `MEMRO_TEST_DATABASE_URL` to the administrator connection.
Run from the repository root.

```sh
cd server
export MEMRO_VECTOR_STORAGE=1 MEMRO_REQUIRE_DB_TESTS=1
go test -count=1 -v -run '^TestVectorStorage$' ./internal/engine
MEMRO_VECTOR_REVERSE=1 go test -count=1 -v -run '^TestVectorStorage$' ./internal/engine
```

On a build with memory row-level security (RLS), set
`MEMRO_REQUIRE_RLS=true` to fail unless both tables enforce their policies
for the reader. Check the logged `rls` flag before comparing runs.

Both layouts reuse the same memory rows. Each starts with fresh embedding
storage inside a savepoint. The test rolls back the table changes and role.
It seeds deterministic random vectors in memory ID order, analyzes the table
and measures a non-owner reader. An owner with 1,000 rows and one with
100,000 rows share the database. Each query includes a project filter and
all its owner's rows are global. One warmup precedes 20 timed searches per
owner per layout. The test checks all 50 IDs, distances and trust flags in
order for every measured query (2,000 comparisons per paired run).

## Results on 2026-12-29

PostgreSQL 16 with pgvector 0.8.1 in Docker Desktop, temporary database on
tmpfs. Values are p50 / p95 in milliseconds for the exact SQL query and
reading its rows. All three paired runs matched in every position.

| Code and first layout | Owner rows | Default | Target 3000 |
|---|---:|---:|---:|
| bcdc2b775, default first | 1,000 | 5.1 / 6.2 | 2.8 / 3.0 |
| bcdc2b775, default first | 100,000 | 251 / 261 | 85 / 90 |
| bcdc2b775, 3000 first | 1,000 | 4.9 / 5.1 | 2.8 / 3.1 |
| bcdc2b775, 3000 first | 100,000 | 254 / 260 | 79 / 82 |
| b4e62aebd, forced RLS, 3000 first | 1,000 | 6.0 / 6.6 | 4.3 / 5.3 |
| b4e62aebd, forced RLS, 3000 first | 100,000 | 1,040 / 1,224 | 648 / 753 |

On the first run, total embedding storage including indexes fell from
301,088,768 to 282,247,168 bytes. The main heap grew from 14,270,464 to
275,800,064 bytes as TOAST storage fell from 280,444,928 to 8,192 bytes.
Queries reading only metadata may therefore touch more pages. Seeding took
7.3 vs 6.9 seconds in the first run and 7.4 vs 8.6 seconds under RLS
(default vs 3000). These few samples do not establish a write speedup.

This measures freshly loaded 512-dimensional rows. Changing a table option
does not rewrite old rows. Measure other dimensions, selective projects,
mixed writes and metadata-only reads separately. The benchmark excludes
model inference, hybrid ranking, HNSW, API overhead and durable disk I/O.
It makes no production latency or relevance claim.
