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

## Follow-up on 2027-01-01

### Keyword stage

[Hosted run](https://github.com/memrohq/memro/actions/runs/53048492688) with the engine scale workflow's `recall_comparison` option, PostgreSQL 16 and pgvector 0.8.1. The #518 owner, project and text distribution were retained. This isolates keyword retrieval without an embedding service. All rows are semantic, so adding that type filter forces live counts over the identical corpus. The maintained path already shipped in #522. Ten alternating samples after a warmup make p95 the maximum.

| Rows | Term | Live p50 / p95 ms | Maintained p50 / p95 ms |
|---:|---|---:|---:|
| 10,000 | 7777 | 2.84 / 3.29 | 1.14 / 1.44 |
| 10,000 | shard25 | 3.74 / 3.80 | 1.96 / 2.03 |
| 1,000,000 | 7777 | 79.77 / 86.36 | 5.86 / 8.07 |
| 1,000,000 | shard25 | 137.28 / 141.03 | 42.54 / 44.90 |

The unique term returned identical IDs and scores. The broad term can fill the unordered shortlist differently. A project needs just the project and global counter buckets per stem. All-project queries sum across buckets. Matching and ranking still cost more at one million rows. These numbers do not measure end-to-end hybrid recall.

### Candidate precision

Ran both modes of [the halfvec fixture](halfvec.md) on disposable PostgreSQL 17 with pgvector 0.8.7. Each distribution had 10,000 rows, 512 dimensions and 50 probes. At ef_search 100 the large owner's vector index used 27,320,320 bytes and the halfvec index used 13,672,448. The latter selects 20 candidates and reranks ten using full precision. This isolates the index at depth ten. The engine applies the same factor to its larger retrieval depth.

| Distribution | Vector recall@10 / p95 ms | Halfvec recall@10 / p95 ms |
|---|---:|---:|
| Clustered | 100% / 1.344 | 99.8% / 1.077 |
| Uniform | 49.0% / 7.848 | 50.6% / 6.269 |

At the default ef_search 40, clustered recall was 97.6% and 97.4% respectively. The low uniform recall makes this unsuitable as a default. Keep exact reads until the account's own quality gate passes.

### Mixed load

The #518 reserve comparison uses a 20-connection pool, 10,000 rows, 512 dimensions and simultaneous bursts of 70 recalls, 70 saves and 70 claims. Each cell is the median of three burst p95s in ms. Each runner alternated the reserve settings.

| Build | Slots reserved | Recall | Save | Claim |
|---|---:|---:|---:|---:|
| [Main](https://github.com/memrohq/memro/actions/runs/53048367053) | 0 | 468.9 | 218.6 | 219.2 |
| Main | 5 | 315.9 | 136.4 | 136.7 |
| [Revision reads bounded](https://github.com/memrohq/memro/actions/runs/53048756086) | 0 | 441.0 | 196.0 | 201.3 |
| Revision reads bounded | 5 | 403.2 | 164.2 | 163.5 |

These measurements predate the review change to use one admission across both revision checks and retrieval. The reserve improved the three medians within each run. The new limited build was slower than the previous limited build across runners. There is no cross-build speedup claim. The change enforces the reserve during cache checks, verified by saturating the gate with warm search and graph results. The 50 ms save target remains open. Both features stay opt-in.
