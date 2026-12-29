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
Run from the repository root. Ordinary test builds exclude this benchmark.
Tagged runs also skip it under `-short` or without `MEMRO_VECTOR_BENCH=1`.

```sh
cd server
export MEMRO_REQUIRE_DB_TESTS=1 MEMRO_VECTOR_BENCH=1
go test -tags vector_storage -count=1 -v -run '^TestVectorStorage$' ./internal/engine
MEMRO_VECTOR_REVERSE=1 go test -tags vector_storage -count=1 -v -run '^TestVectorStorage$' ./internal/engine
```

The default is 512 dimensions. Set `MEMRO_VECTOR_DIMS` to 384, 512,
1024 or 1536. Add `MEMRO_VECTOR_WIDE=1` to compare a third layout with a
7,000-byte target. The larger fixtures need more temporary storage.
For example, to run the 1,536-dimensional comparison in reverse order
from the server directory, use

```sh
MEMRO_VECTOR_DIMS=1536 MEMRO_VECTOR_WIDE=1 MEMRO_VECTOR_REVERSE=1 \
  go test -tags vector_storage -count=1 -v -run '^TestVectorStorage$' ./internal/engine
```

On a build with memory row-level security (RLS), set
`MEMRO_REQUIRE_RLS=true` to fail unless both tables enforce their policies
for the reader. Check the logged `rls` flag before comparing runs.

All layouts reuse the same memory rows. Each starts with fresh embedding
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

These initial runs measure freshly loaded 512-dimensional rows. Changing a table option
does not rewrite old rows. Measure other dimensions, selective projects,
mixed writes and metadata-only reads separately. The benchmark excludes
model inference, hybrid ranking, HNSW, API overhead and durable disk I/O.
It makes no production latency or relevance claim.

## Which dimensions benefit?

The 3,000-byte setting only changed the physical layout for 512 dimensions
among the three sizes tested. A 384-dimensional vector already fit inline.
At 1,536 dimensions the vector stayed out of line, matching the hosted
model's width. A PostgreSQL benchmark at 384 dimensions does not measure
the offline SQLite search path.

The following are individual 100K p50 / p95 SQL runs in milliseconds on
bcdc2b775 without RLS. The reverse runs include an additional metadata
count before timing vector reads. Compare layouts within a run. The 384
timings moved in opposite directions with run order despite identical
storage, so they provide no evidence of a speedup.

| Dimensions | First layout | Default | Target 3000 | Target 7000 |
|---|---|---:|---:|---:|
| 384 | Default | 71 / 77 | 154 / 191 | — |
| 384 | 3000 | 162 / 192 | 93 / 101 | — |
| 1536 | Default | 428 / 742 | 428 / 622 | 179 / 204 |
| 1536 | 7000 | 440 / 543 | 480 / 1,318 | 162 / 202 |

Every ranked candidate matched in both orders. At 1,536 dimensions, the
default and 3,000 layouts both used 14.3 MB of heap and 836.8 MB of TOAST.
The noisy reverse 3,000 run also took 36.9 seconds to seed versus 17.3
seconds at default. Neither direction establishes an improvement at 3,000.

Keeping these wider vectors inline at 7,000 raised the heap to 827.4 MB
while total storage declined from 857.4 MB to 834.0 MB. In the reverse run
a model-filtered count over the 100K rows read no vector values but took
147 / 158 ms at 7,000 versus 17 / 18 ms at default. The metadata cost and
cache pressure warrant mixed-workload testing before considering this
setting for a hosted database. Existing rows keep their storage until
rewritten. No table rewrite is part of the experiment outside the disposable
test database.

As a control, the same updated benchmark at 512 dimensions returned
253 / 266 ms for exact reads at default versus 78 / 85 ms at 3,000.
The corresponding metadata count rose from 17 / 17 ms to 61 / 63 ms.
The tradeoff matters for deployments with frequent metadata scans.
