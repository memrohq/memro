# Contradiction checks during recall

The first 10K baseline CPU profile attributed 390 of 1,140 sampled Go milliseconds to resolving contradictions. Repeating regular expressions, extracting numbers and constructing word sets for every pair dominated this stage. Each recall now reuses features for that result only. Pair order, explicit update links and scoring thresholds stay unchanged. Feature storage scales with the total input text. Pair comparisons are still quadratic.

## Isolated resolver

Run from server. For e50b0386f copy only contradiction_cost_test.go from this change into internal/engine.

```sh
go test ./internal/engine -run TestBatchContradictions -bench '^BenchmarkResolveRecall$' -benchmem -benchtime=450ms -count=3
```

Apple M2, median of three benchmark means. The comparison ran the original and revised functions under separate names in one local test binary. The 50-result case repeats a 22-note set with distinct timestamps. It includes slot changes, negations, duration changes and unrelated notes.

| Results | Before ms | After ms | Before / after bytes per op | Before / after allocations |
|---:|---:|---:|---:|---:|
| 2 | 0.0214 | 0.0178 | 427 / 427 | 10 / 10 |
| 10 | 1.429 | 0.227 | 60,130 / 16,510 | 1,226 / 295 |
| 50 | 27.910 | 1.909 | 1,319,748 / 135,083 | 26,190 / 2,596 |

The committed regression compares per-pair and batched results in 60 deterministic trials. A separate local comparison with the original pair functions from e50b0386f matched all 1,000 randomized batches of up to 24 notes, including counting, aggregation and unknown or equal timestamps.

## Full recall

Two [scale](engine-scale.md) comparisons, first baseline then candidate, then reversed. Each used a fresh PostgreSQL 16 database, pgvector 0.8.1, 10K notes, 32 dimensions, 100 searches per stage and a burst of 210 agents. Times are p50 / p95 / p99 in milliseconds. Mixed recall includes 70 agents. The fixture checks scope and vector ordering independently of the randomized contradiction checks.

| Stage | Baseline | Candidate | Baseline second pair | Candidate second pair |
|---|---:|---:|---:|---:|
| cold | 15.452 / 17.425 / 21.111 | 17.127 / 43.202 / 62.879 | 20.523 / 25.183 / 31.459 | 14.162 / 16.145 / 21.166 |
| warm | 15.222 / 16.940 / 17.994 | 12.664 / 15.726 / 17.118 | 20.614 / 32.481 / 36.080 | 14.863 / 20.658 / 22.492 |
| cached | 0.358 / 0.531 / 0.609 | 0.371 / 0.774 / 2.546 | 0.591 / 1.744 / 2.814 | 0.298 / 0.627 / 0.893 |
| mixed recall | 237.321 / 252.199 / 252.757 | 201.548 / 206.392 / 207.068 | 459.858 / 498.627 / 499.383 | 260.123 / 264.846 / 265.457 |
| mixed save | 69.352 / 108.629 / 112.755 | 52.539 / 79.399 / 82.447 | 116.656 / 178.422 / 182.628 | 78.164 / 111.057 / 113.409 |
| mixed claim | 78.271 / 109.652 / 119.529 | 57.452 / 84.200 / 88.242 | 120.659 / 178.547 / 193.837 | 84.793 / 114.129 / 114.872 |

Warm Go allocations fell from 5,610 to 4,654 per search in the first pair. Uncached recall still made seven SQL calls. Both tenant probes returned 10/10 in each run and no stale result appeared in the top ten. Latency varied with host load and cold p95 increased in the first pair. The isolated speedup applies to the resolver only.
