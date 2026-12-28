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
