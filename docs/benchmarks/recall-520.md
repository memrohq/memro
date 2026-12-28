# Scoped keyword counts at scale

Baseline 1cc05a1de against the keyword statistics migration, with the same #518 Go fixture (372b66d), PostgreSQL 16 / pgvector 0.8.1 on a shared Mac. Both runs used local embeddings, 512 dimensions at 100K and 32 at 1M, a 10-connection pool and 10 warm searches per size. Vectors are exact in both runs. The 1M dimension reduction was necessary for the capped local database volume. Compare within each size only.

Before changing the query, EXPLAIN ANALYZE on the 1M shard25 probe took 1,129 ms, including 932 ms in weights. It counted the corpus and evaluated the same document frequency three times. A pgx query tracer measured the keyword and vector statements separately from end-to-end Engine.Search. The timed portion used the cold, warm, cached, small and insert stages of #518. The fixture was analyzed after loading.

| Size | Operation | Before p50 / p95 / p99 ms | After p50 / p95 / p99 ms | SQL/op before → after |
|---|---|---|---|---|
| 100K | Warm keyword stage | 70.20 / 81.79 / 81.79 | 37.17 / 61.34 / 61.34 | 1 → 1 |
| 100K | Warm hybrid | 506.54 / 536.93 / 536.93 | 475.26 / 566.53 / 566.53 | 7 → 7 |
| 100K | Cached | 0.89 / 1.03 / 1.03 | 0.48 / 0.69 / 0.69 | 1 → 1 |
| 100K | Insert | 0.64 / 1.78 / 1.78 | 1.98 / 3.97 / 3.97 | 1 → 1 |
| 1M | Warm keyword stage | 540.01 / 939.25 / 939.25 | 133.09 / 198.94 / 198.94 | 1 → 1 |
| 1M | Warm hybrid | 1512.48 / 2245.63 / 2245.63 | 761.55 / 2505.91 / 2505.91 | 7 → 7 |
| 1M | Cached | 0.86 / 1.23 / 1.23 | 0.46 / 0.52 / 0.52 | 1 → 1 |
| 1M | Insert | 1.41 / 3.95 / 3.95 | 2.02 / 4.61 / 4.61 | 1 → 1 |

With ten samples both tail percentiles are the maximum. Keyword work fell, but hybrid tail latency rose at both sizes. The slowest 1M vector scan alone took 2,312 ms after the change. Other local workloads overlapped portions of the runs. The trigger adds work to each write, which the client statement count excludes. Each distinct stem costs one counter per owner/project, plus the corpus total. Deploy migration 0090 in a maintenance window because its initial backfill blocks concurrent writes. Keep the populated table on an application rollback until the migration can be retired safely.

TestKeywordStatsMatchScopedCounts compares ordered IDs and BM25 scores against live counts for the same all-semantic fixture, before and after edits, project moves, action changes, rollback and cascading deletion. It also verifies the stored lengths and document counts. Ranking still uses candidate-average length, as before.
