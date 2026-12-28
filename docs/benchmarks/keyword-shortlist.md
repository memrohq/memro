# Keeping rare terms in keyword recall

An agent searching for `deployment zirconium` missed the only billing note about zirconium after 6,000 deployment logs. The first 5,000 matches can fill up before BM25 sees the important term. On e50b0386f the new regression test failed at rank one. With the reservation the target ranks first, including in a separate historical probe with an expired alternative.

When the sum of document frequencies exceeds 5,000, take the rarest terms whose cumulative frequency fits 256. This conservative upper bound can overcount overlap. The ordinary query fills every remaining slot, excluding IDs already selected. Both paths apply the same access, validity and replacement filters. At most 5,000 distinct rows reach BM25 in one SQL statement. For current-intent queries that hide superseded facts, count up to 257 eligible matches per term only when overflow is possible. This preserves BM25 weights while preventing 300 superseded matches from disqualifying the only current note. If even the least common term has 257 eligible matches, the original cutoff still applies.

## Measurements

On an Apple M2 with Docker PostgreSQL 16 and pgvector 0.8.1, run from server with MEMRO_TEST_DATABASE_URL pointing at a disposable database. For the baseline copy only the benchmark file onto e50b0386f.

```sh
go test -run '^$' -bench '^BenchmarkKeywordShortlist$' -benchmem -benchtime=60x ./internal/engine
go test -count=1 -run '^TestKeyword' ./internal/engine
```

Keyword stage only, 10,000 notes per database, 60 samples per query. Values are p50 / p95 / p99 in ms, with p99 equal to the maximum.

| Query | Baseline | Reserved slots |
|---|---:|---:|
| shard25 | 2.44 / 3.11 / 4.87 | 3.04 / 3.94 / 4.48 |
| shard25 missing | 2.46 / 2.94 / 3.16 | 3.65 / 5.08 / 6.26 |
| deployment report | 53.79 / 88.21 / 126.20 | 58.17 / 71.93 / 78.43 |
| deployment shard25 | 52.12 / 71.15 / 72.78 | 68.85 / 90.34 / 95.17 |

The goal is recall quality. The extra lookup has a cost. The mixed-term query allocated 20,158 versus 16,709 Go bytes per operation. The shared host varied even for the single-word control, which skips reservation.

## End-to-end check

Run the [scale benchmark](engine-scale.md) with 10,000 rows, 32 dimensions, 100 samples and a burst of 210 agents. Both versions scored 10/10 for both exact-vector probes and exposed zero stale notes in the top ten. These probes check ordering and scope. The regression test above checks rare-term relevance.

| Stage | Baseline p50 / p95 / p99 ms | Reserved p50 / p95 / p99 ms |
|---|---:|---:|
| cold | 21.399 / 28.708 / 34.064 | 19.057 / 25.406 / 29.805 |
| warm | 17.703 / 21.341 / 30.353 | 14.060 / 15.558 / 17.424 |
| cached | 0.326 / 0.621 / 0.732 | 0.302 / 0.403 / 0.487 |
| save | 1.873 / 3.065 / 4.120 | 0.838 / 1.261 / 1.373 |
| mixed recall | 253.532 / 275.490 / 275.927 | 175.576 / 186.758 / 188.608 |
| mixed save | 74.707 / 104.664 / 106.392 | 45.017 / 69.279 / 71.888 |
| mixed claim | 76.256 / 108.038 / 109.194 | 47.970 / 71.306 / 74.574 |
| mixed | 95.020 / 271.567 / 275.581 | 60.115 / 184.634 / 187.139 |

An earlier version applied the 5,000-row limit only after excluding reserved rows. Cold p95 reached 185.61 ms against 92.16 ms on a loaded machine. Limiting the ordinary matches before exclusion also bounds the input to that join. In a separate 100-query replay this version measured 28.54 ms cold p95. Machine load changed between runs, so these numbers cannot establish a speedup. Uncached recall still used seven SQL statements and cached recall one.
