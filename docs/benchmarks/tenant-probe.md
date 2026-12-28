# How unrelated rows affect a small account

Hold a 100-memory account fixed. Measure warm hybrid recall, add unrelated private memories in the same database, analyze the tables and repeat. The other tenants use the same project name and keywords and have closer vectors. Every search must return ten results and every ID must belong to the original account.

From `server/`, set `MEMRO_TEST_DATABASE_URL` to a disposable PostgreSQL database with pgvector and permission to create databases. Run the probe directly, since it produces timings instead of the profiles expected by the full scale script.

```sh
for owners in 1 100 1000; do
  SCALE_NEIGHBORS=$owners SCALE_ROWS=100000 SCALE_DIMS=512 \
    SCALE_SAMPLES=100 SCALE_AGENTS=3 \
    go test -timeout 3h -count=1 -v -run '^TestScale$' ./internal/scale || break
done
```

Each run distributes SCALE_ROWS across SCALE_NEIGHBORS other owners (up to 10,000). Both PROBE lines identify the planned addition. The before phase has zero unrelated memories. The existing harness requires SCALE_AGENTS but the probe runs serially. It discards five warmup requests per phase, invalidates the result cache for every request and retains the query embedding. Timing covers Engine.Search, excluding setup and ID validation.

## Local observations

Base 358cb0eda on a shared Apple Silicon Mac, PostgreSQL 16 with pgvector 0.8.1 on tmpfs, 512-dimensional fixture vectors, 100 measured searches per phase. Each search issued seven SQL statements. All returned IDs passed the ownership check.

| Added rows | Other owners | Before p50 / p95 / p99 (ms) | After p50 / p95 / p99 (ms) |
|---:|---:|---:|---:|
| 10,000 | 1 | 5.02 / 6.27 / 7.41 | 5.84 / 6.50 / 6.94 |
| 100,000 | 1 | 5.23 / 6.57 / 9.67 | 6.07 / 7.84 / 9.11 |
| 100,000 | 100 | 5.12 / 5.51 / 5.93 | 6.03 / 6.79 / 8.31 |
| 100,000 | 1,000 | 5.13 / 5.79 / 6.60 | 6.09 / 9.54 / 11.68 |

Median latency rose by roughly one millisecond. In a separate 100K single-neighbor diagnostic, EXPLAIN ANALYZE of the small account's semantic query used idx_memories_tenant_agent and looked up embeddings by primary key. The plan did not scan all vectors. Recheck plans on the target database before changing indexes.

The before phase always runs first. Repeated access updates, planning, background work and host load can affect these measurements. The probe measures idle neighbors and one private query shape. It leaves concurrent contention, shared-team queries, production networking, and million-row performance at full width unmeasured. The original [million-row run](scale-1000000.md) used 32 dimensions and an earlier revision, so it cannot establish a speedup against these results.

## Concurrent neighbors

Add SCALE_WAVES to run the same small account alongside repeated bursts. Run both orders on a quiet machine. Each iteration creates a fresh disposable database.

```sh
for reserve in 0 5 5 0; do
  SCALE_NEIGHBORS=1000 SCALE_ROWS=100000 SCALE_DIMS=512 SCALE_SAMPLES=100 \
    SCALE_AGENTS=210 SCALE_WAVES=30 SCALE_WRITE_RESERVE=$reserve \
    go test -timeout 20m -count=1 -v ./internal/scale || break
done
```

Each wave releases 211 goroutines together. One searches the original account and checks every returned ID. Of the 1,000 neighbors, the same 70 search their own rows, 70 each insert one private memory, and 70 each claim a fresh resource in their own scope. All result caches for these searches are invalidated before each call. Queries reuse a single embedding. This measures distinct-account contention without a shared file lock or a paid model. Saves use the store directly and omit embedding generation.

The harness drains each wave and fails on any error, denied claim, unexpected result count or out-of-scope foreground ID. Throughput counts all 6,330 operations divided by the sum of wave durations, excluding setup. Each worker's timer starts after the barrier and includes any cache invalidation and result validation. In the serial phases those two steps are outside the timer. The pool reports successful acquisitions that found no free connection, including connection construction. Cumulative wait time sums waits across workers and can exceed elapsed time.

### Local burst results

Same host and 512-dimensional fixture, 100K rows spread over 1,000 neighbors. Both configurations use 20 connections. Reserve 5 limits concurrent uncached searches to 15. Each row is one run in chronological order.

| Reserve | Idle foreground p95 ms | Loaded foreground p50 / p95 / p99 ms | Neighbor recall p95 ms | Save p95 ms | Claim p95 ms | Ops/s |
|---:|---:|---:|---:|---:|---:|---:|
| 0 | 9.37 | 324.82 / 546.78 / 559.97 | 565.50 | 123.71 | 131.54 | 541.6 |
| 5 | 9.83 | 106.82 / 276.86 / 334.48 | 295.43 | 67.72 | 73.23 | 937.2 |
| 5 | 11.17 | 139.93 / 382.76 / 387.53 | 465.63 | 107.37 | 120.89 | 593.6 |
| 0 | 9.64 | 293.61 / 394.27 / 395.80 | 375.92 | 85.63 | 96.89 | 654.8 |

All 25,320 operations completed. Foreground p99 is the maximum of 30 samples. Pool counters were added for the reverse pair. With the reserve, 6,292 of 19,110 acquisitions found the pool empty (281 seconds summed wait). Without it, 18,469 of 19,110 did (641 seconds). Waiting for a search slot happens outside those counters.

Simultaneous demand had a much larger effect than idle row growth in this test. Limiting searches reduced pool contention, but the effect on write p95 and throughput reversed between pairs. Keep the current default until a controlled sustained-load test separates time in the search queue from SQL time and pool waits. This test gives no evidence that partitioning the tables would fix that contention.
