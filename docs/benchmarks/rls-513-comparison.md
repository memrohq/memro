# RLS cost comparison (#513)

The baseline and RLS run use the same scale harness, current-main base `1a0a46b51`, 512 dimensions, 210 agents and 100 samples per stage. The baseline was measured on current main without the #513 worktree changes; the RLS reports include those changes. Times are milliseconds.

| Memories | Stage | Baseline p50 | Baseline p95 | RLS p50 | RLS p95 | p50 change | p95 change |
|---:|---|---:|---:|---:|---:|---:|---:|
| 10k | cold recall | 39.388 | 70.602 | 50.285 | 69.350 | +27.7% | -1.8% |
| 10k | warm recall | 47.561 | 87.964 | 40.926 | 48.350 | -14.0% | -45.0% |
| 100k | cold recall | 241.515 | 285.507 | 266.322 | 392.750 | +10.3% | +37.6% |
| 100k | warm recall | 240.342 | 268.152 | 269.621 | 495.271 | +12.2% | +84.7% |

## Where the statements went

The pgx tracer counts transaction control statements. Initially each of the seven reads ran its own `BEGIN`, one `SELECT` setting all three transaction-local scope values, and `COMMIT`. That added 21 statements, for 28 total.

| Hybrid recall path | Reads | Scoped transactions | SQL/op |
|---|---:|---:|---:|
| Baseline | 7 | 0 | 7 |
| Initial RLS | 7 | 7 | 28 |
| Share result reads and use the identity table directly | 7 | 3 | 16 |
| Share vector search with result reads | 7 | 2 | 13 |
| Result cache hit | 1 | 0 | 1 |

The revision lookup touches only `agent_identities`. Keyword retrieval runs in its own scoped transaction while the embedding request is in flight, so a slow model cannot hold a pool connection. Vector search and result reads then share a second transaction. Decomposition and reranking can require additional model calls and use separate scopes for candidate queries.

Both scales measured 13 SQL/op on cold, warm and small-tenant recall, a 54% reduction from the initial RLS implementation. Both returned 10/10 for each recall check and zero stale top-ten results. Latency remains mixed, particularly the 100k warm p95. These are single local runs, not a reliable estimate of production latency. The scale harness used the PostgreSQL superuser, which bypasses policy evaluation even under FORCE RLS. These runs measure application scoping overhead. The separate non-superuser test checks policy enforcement.
