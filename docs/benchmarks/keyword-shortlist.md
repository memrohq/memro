# Keeping rare terms in keyword recall

An agent searching for `deployment zirconium` missed the only billing note about zirconium after 6,000 deployment logs. The first 5,000 matches can fill up before BM25 sees the important term. On e50b0386f the new regression test failed at rank one. With the reservation the target ranks first, including in a separate historical probe with an expired alternative.

When the sum of document frequencies exceeds 5,000, take the rarest terms whose cumulative frequency fits 256. This conservative upper bound can overcount overlap. The ordinary query fills every remaining slot, excluding IDs already selected. Both paths apply the same access, validity and replacement filters. At most 5,000 distinct rows reach BM25 in one SQL statement. If even the least common term occurs in 257 documents, the original cutoff still applies.

## Measurements

On an Apple M2 with Docker PostgreSQL 16 and pgvector 0.8.1, run from server with MEMRO_TEST_DATABASE_URL pointing at a disposable database. For the baseline copy only the benchmark file onto e50b0386f.

```sh
go test -run '^$' -bench '^BenchmarkKeywordShortlist$' -benchmem -benchtime=60x ./internal/engine
go test -count=1 -run '^TestKeyword' ./internal/engine
```

Keyword stage only, 10,000 notes per database, 60 samples per query. Values are p50 / p95 / p99 in ms, with p99 equal to the maximum.

| Query | Baseline | Reserved slots |
|---|---:|---:|
| shard25 | 2.44 / 3.11 / 4.87 | 3.79 / 7.35 / 12.81 |
| shard25 missing | 2.46 / 2.94 / 3.16 | 4.12 / 6.87 / 8.16 |
| deployment report | 53.79 / 88.21 / 126.20 | 54.13 / 64.53 / 71.40 |
| deployment shard25 | 52.12 / 71.15 / 72.78 | 49.95 / 51.69 / 52.21 |

The goal is recall quality. The shared host varied even for the single-word control, which skips reservation. Selective queries slowed down. The mixed-term query allocated 20,287 versus 16,709 Go bytes per operation. EXPLAIN ANALYZE on the selective two-word query showed a bitmap index scan and hash anti join in 2.52 ms. A discarded NOT IN variant scanned all 10,000 rows in 72.31 ms.

Two [scale](engine-scale.md) comparisons ran in opposite orders with 10,000 rows, 32 dimensions, 10 samples and a 210-agent burst. Both versions scored 10/10 on both exact-vector probes and exposed zero stale notes in the top ten. These probes check ordering and scope. The regression test above checks rare-term relevance.

| Stage | Baseline p95 ms, runs 1 / 2 | Reserved p95 ms, runs 1 / 2 |
|---|---:|---:|
| Cold | 14.71 / 15.47 | 71.92 / 74.48 |
| Warm | 14.25 / 14.72 | 15.38 / 17.66 |
| Cached | 0.43 / 0.44 | 0.45 / 1.19 |
| Mixed burst | 219.32 / 214.47 | 421.51 / 210.66 |

Cold p95 was the slowest of ten calls each time. The increase warrants a longer isolated replay before rollout. Uncached recall still used seven SQL statements and cached recall one. The first candidate Go CPU profile attributed 150 of 450 sampled ms cumulatively to contradiction detection. That profile excludes PostgreSQL and cannot explain the cold tail on its own.
