# Half-precision cosine index trial

Part B of #520, measured locally with PostgreSQL 16 and pgvector 0.8.1.
Run against a disposable database with the vector extension installed.

```sh
psql "$MEMRO_TEST_DATABASE_URL" -X -f bench/scale/halfvec.sql
psql "$MEMRO_TEST_DATABASE_URL" -X -v uniform=1 -f bench/scale/halfvec.sql
```

The SQL uses temporary tables, seeded random input and one HNSW expression index at a time. The clustered fixture has 31 topic centers with independent noise for documents and queries. The uniform control removes the shared centers. Both use 10,000 dense 512-dimensional vectors, 50 independent probes, a project filter, and the same full-precision exact cosine reference. The large and small owners have 4,950 and 50 eligible rows. No model calls or user data are involved.

The query uses relaxed iterative scans, checks the large-owner plan for an HNSW scan, then reorders the shortlist at original precision. Short pages fall back to exact search. The table shows mean overlap with exact top 10 and elapsed database milliseconds including planning, reranking and any fallback. The main comparison uses ten candidates. A second halfvec run uses 40 candidates at ef_search 400. The fixture isolates index behavior from API and hybrid ranking. The planner may prefer a sequential scan for the small owner.

## Clustered fixture

- vector index size in bytes was 27,320,320.
- halfvec index size in bytes was 13,672,448.

| Index / candidates | ef_search | Large recall@10 | Large p50 / p95 / p99 ms | Small recall@10 | Small p50 / p95 / p99 ms |
|---|---:|---:|---|---:|---|
| vector/10 | 40 | 99.4% | 0.656 / 0.923 / 1.059 | 100.0% | 0.713 / 0.781 / 1.774 |
| vector/10 | 100 | 99.8% | 0.791 / 0.909 / 0.939 | 100.0% | 0.713 / 0.736 / 0.745 |
| vector/10 | 200 | 99.8% | 0.96 / 1.062 / 1.204 | 100.0% | 0.711 / 0.739 / 0.756 |
| vector/10 | 400 | 99.8% | 2.523 / 3.463 / 3.672 | 100.0% | 0.937 / 1.073 / 1.339 |
| halfvec/10 | 40 | 99.2% | 0.461 / 0.579 / 0.596 | 100.0% | 0.731 / 0.772 / 1.533 |
| halfvec/10 | 100 | 99.6% | 0.581 / 0.709 / 0.737 | 100.0% | 0.738 / 0.774 / 0.819 |
| halfvec/10 | 200 | 99.6% | 0.708 / 0.774 / 0.931 | 100.0% | 0.73 / 0.758 / 0.785 |
| halfvec/10 | 400 | 99.6% | 1.718 / 2.467 / 2.533 | 100.0% | 0.845 / 1.265 / 1.535 |
| halfvec/40 | 400 | 99.6% | 1.995 / 2.648 / 2.826 | 100.0% | 0.919 / 1.029 / 1.063 |

Total exact fallbacks across these runs were 0.

## Uniform fixture

- vector index size in bytes was 27,320,320.
- halfvec index size in bytes was 13,664,256.

| Index / candidates | ef_search | Large recall@10 | Large p50 / p95 / p99 ms | Small recall@10 | Small p50 / p95 / p99 ms |
|---|---:|---:|---|---:|---|
| vector/10 | 40 | 26.0% | 3.632 / 4.804 / 6.573 | 100.0% | 1.002 / 1.39 / 1.612 |
| vector/10 | 100 | 50.6% | 8.059 / 9.279 / 9.487 | 100.0% | 1.199 / 1.303 / 1.36 |
| vector/10 | 200 | 70.4% | 14.537 / 16.11 / 16.633 | 100.0% | 1.315 / 1.46 / 1.609 |
| vector/10 | 400 | 91.2% | 24.441 / 28.044 / 29.062 | 100.0% | 1.432 / 1.627 / 1.679 |
| halfvec/10 | 40 | 26.4% | 2.465 / 3.418 / 3.54 | 100.0% | 0.962 / 1.073 / 1.317 |
| halfvec/10 | 100 | 50.0% | 5.536 / 9.82 / 17.71 | 100.0% | 1.207 / 2.498 / 6.375 |
| halfvec/10 | 200 | 70.0% | 9.206 / 10.827 / 12.922 | 100.0% | 1.37 / 2.164 / 2.218 |
| halfvec/10 | 400 | 90.0% | 12.447 / 15.254 / 18.003 | 100.0% | 1.348 / 1.6 / 2.01 |
| halfvec/40 | 400 | 90.0% | 12.758 / 15.131 / 15.528 | 100.0% | 1.244 / 1.405 / 1.439 |

Total exact fallbacks across these runs were 0.

## Decision

Keep stored vectors and production settings unchanged. Halfvec roughly halved index storage. On the clustered large-owner workload, ef_search 100 gave 99.8% full-precision recall and 99.6% half-precision recall. The uniform stress case fell to 50.6% and 50.0% respectively. Returning a full page does not guarantee the right neighbors. A larger candidate list cannot recover neighbors the graph never visited.

Repeat on representative embedding outputs before picking a default. The graph construction itself can vary between builds. Differences of a few neighbors out of 500 are too small to attribute to precision alone.
