# Exact vector reads under row-level security

The question is whether changing how PostgreSQL checks team membership
helps a 100,000-row owner without slowing small scopes or individual reads.
The candidate replaces the correlated embedding check in migration 0095
with membership in a set of visible memory IDs. It lives only in
`internal/testdb/testdata` and runs inside a transaction that rolls back.
The benchmark leaves the installed policy unchanged.

## Reproduction

From the repository root, point `MEMRO_TEST_DATABASE_URL` at a disposable
PostgreSQL instance with pgvector. Use a test administrator that can
create the package database, install extensions, create a temporary role
and switch to it. Each timed query runs as a non-owner with both policies
active. Never use a hosted or production database.

```sh
cd server
export MEMRO_REQUIRE_DB_TESTS=1 MEMRO_RLS_BENCH=1
go test -count=1 -run '^TestEmbeddingPolicyEquivalence$' ./internal/db
go test -tags rls_read -count=1 -v -run '^TestEmbeddingReadPlans$' ./internal/engine
MEMRO_BENCH_TEAM=1 MEMRO_BENCH_REVERSE=1 \
  go test -tags rls_read -count=1 -v -run '^TestEmbeddingReadPlans$' ./internal/engine
```

The opt-in test generates 1,536-dimensional random vectors with fixed
seeds, uses the same fixture for both arms and compares every ID, trust
flag and distance in rank order. It times 20 queries per case after an
`EXPLAIN (ANALYZE, BUFFERS)` warmup. Each arm uses a separate statement
name to keep prepared plan history independent. The plan logged for a
warmup may differ from the plan used later. Timings include collecting 50
candidates and exclude inference, network HTTP, hybrid ranking and reranking.

| Case | Eligible rows |
|---|---:|
| Small owner alongside the large owner | 1,000 |
| Selective project with only global rows on the large account | 1,000 |
| Large owner, project plus global rows | 100,000 |
| Team search from the small account, with sharing enabled | 101,000 |
| One teammate embedding by its ID, with sharing enabled | 1 |

The separate visibility test covers owner, team, profile, another tenant,
wrong tenant and team, missing scope and privileged maintenance. It checks
the write policy expression is unchanged. It also tests real transaction
scope changes through one physical connection using the installed policy.

## Local results, 2026-12-29

PostgreSQL 16, pgvector 0.8.1, Docker Desktop with a tmpfs database.
The installed policy is from b4e62aebd. These are p50 / p95 in milliseconds
on a shared development machine. Run order and host load affect timings.

| Shared fixture, candidate first | Installed | Candidate |
|---|---:|---:|
| Small owner | 8.4 / 11.0 | 8.6 / 9.6 |
| Selective project | 8.5 / 9.0 | 106 / 110 |
| Large owner | 965 / 1,569 | 869 / 1,054 |
| Whole team | 1,650 / 2,821 | 988 / 1,718 |
| One teammate embedding | 0.40 / 0.52 | 97 / 105 |

All 4,000 ranked positions matched. The team point check also returned
the expected model on every call. The selective project's installed plan
used the agent/project index and looked up embeddings for 1,000 memories.
The candidate switched to a hash join scanning the entire embedding table.
Checking membership in the full team set also makes a single-row read
expensive. Keep the candidate out of production.

| Personal fixture, installed first | Installed | Candidate |
|---|---:|---:|
| Small owner | 8.5 / 9.9 | 26 / 55 |
| Selective project | 8.6 / 9.7 | 19 / 26 |
| Large owner | 1,624 / 3,380 | 851 / 1,501 |

All 3,000 ranked positions matched. The variation across fixtures is
substantial. This is a diagnostic result, not a production latency estimate.
Before changing the policy, repeat with the same distribution in both
orders, including single-row reads, narrow projects and a large team.

## Sharing the keyword transaction on a query-vector cache hit

Keep the existing transaction boundaries. In [#599](https://github.com/memrohq/memro/pull/599)
we tried moving keyword retrieval into the scoped transaction that already
runs vector retrieval and hydration. This saved three statements per warm
hybrid recall, but p95 improved in one comparison and regressed in the other.

This separate experiment timed the full Go search path on 2026-12-29.
A temporary overlay on the scale test switched the shortcut in b6e848bc
off, on, on and off against one 100,000-memory fixture with 512-dimensional
vectors. Each arm ran 20 searches for `shard25` in project `board` with a
warm query vector and a cleared result cache. The reader was a non-owner
with row security active on both tables. The provider was a local fixture.
The commands above exercise the policy comparison only.

| Run | SQL per recall | Allocations per recall | p50 ms | p95 ms | p99 ms |
|---|---:|---:|---:|---:|---:|
| Baseline 1 | 13 | 5,107 | 1,369 | 2,064 | 2,398 |
| Shared 1 | 10 | 5,084 | 1,345 | 2,031 | 2,124 |
| Shared 2 | 10 | 5,072 | 1,311 | 2,070 | 2,348 |
| Baseline 2 | 13 | 5,109 | 1,293 | 1,782 | 2,040 |

With 20 samples per arm, p99 is the slowest observation. The Go CPU
profile recorded 240 ms of samples over 118 seconds of wall time. It
excludes PostgreSQL. A follow-up should measure database execution and
connection waits separately before changing transaction boundaries.

## Evaluating request settings once per statement

A second experiment keeps the correlated team lookup from 0095. Each
`current_setting` in the two read policies is wrapped in a scalar subquery.
The PostgreSQL 17 plans show separate InitPlans for these expressions.
Each executed once or was skipped, including when the policy checked a
teammate's memory. No setting is cached between requests. The fixture
rolls back both policy changes and compares the original write checks.

Run these commands from `server` with the disposable database described
above. The switch selects 384 dimensions so the vectors fit inline.
Compare the two arms within each run. The 1,536-dimensional results above
use a different storage layout and a different candidate.

```sh
export MEMRO_REQUIRE_DB_TESTS=1 MEMRO_RLS_BENCH=1
export MEMRO_BENCH_TEAM=1 MEMRO_BENCH_SCOPE_ONCE=1
go test -count=1 -run '^TestEmbeddingPolicyEquivalence$' ./internal/db
for order in 0 1; do
  MEMRO_BENCH_REVERSE=$order go test -tags rls_read -count=1 -v \
    -run '^TestEmbeddingReadPlans$' ./internal/engine
done
```

Local PostgreSQL 17 and pgvector on Apple M2, JIT disabled. The paired
runs used the policies from 13b3dbf24, with 20 timed reads per case.
Each cell gives installed / candidate p95 in milliseconds.

| Case | Installed first | Candidate first |
|---|---:|---:|
| Small owner | 4.47 / 3.65 | 4.26 / 3.82 |
| Selective project | 4.22 / 3.51 | 4.07 / 3.50 |
| Large owner | 415 / 318 | 412 / 326 |
| Whole team | 615 / 576 | 630 / 573 |
| One teammate embedding | 0.233 / 0.081 | 0.073 / 0.328 |

The large owner's median fell from 347 to 311–313 ms. All 8,000 ranked
positions across the two runs matched on ID, distance and trust. Single-row
p95 moved in opposite directions and the median rose from 43–45 to 51 µs.
This remains an exact SQL benchmark. Test other dimensions, pooled
concurrency and end-to-end recall before considering a migration.
