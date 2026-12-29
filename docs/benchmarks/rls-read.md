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
