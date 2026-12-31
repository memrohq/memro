# Engine scale benchmark

Run the same workload on a base commit and a candidate before changing search, storage or evolution. Compare like hardware, database settings, vector dimensions, concurrency and sample counts. The engine uses an in-process HTTP embedding fixture. No credentials, external inference or user data are needed.

## Local run

Use a disposable PostgreSQL 16 database with pgvector and permission to create databases. From the repo root, with Docker, Node.js 18 or newer for the wake worker, and the Go version in `server/go.mod` installed, run

```sh
docker run --rm -d --name memro-scale -p 127.0.0.1:55432:5432 \
  -e POSTGRES_PASSWORD=benchmark pgvector/pgvector:0.8.1-pg16
until docker exec memro-scale pg_isready -U postgres; do sleep 1; done
export MEMRO_TEST_DATABASE_URL=postgres://postgres:benchmark@127.0.0.1:55432/postgres
bench/scale/run.sh 10000
bench/scale/run.sh 100000
bench/scale/run.sh 1000000
docker stop memro-scale
```

Each run creates, migrates and drops a new test database. Leave space for vectors, indexes, WAL and temporary files. The script overwrites only the matching `docs/benchmarks/scale-<rows>.md` report and prints a fresh temporary directory with the log and profiles. Inspect those with `go tool pprof -top /path/to/cpu.pprof` and `go tool pprof -top /path/to/heap.pprof`. The CPU profile covers the Go workload after initial seeding, including mixed-load setup. The heap profile samples live memory after GC. Neither measures PostgreSQL CPU or heap.

Set `SCALE_DIMS` (512), `SCALE_SAMPLES` (100) or `SCALE_AGENTS` (210) to override defaults. For a quick smoke run use `SCALE_SAMPLES=3 SCALE_AGENTS=12 bench/scale/run.sh 10000`. For CI select **Engine scale benchmark → Run workflow**, choose the branch and size, then download the report, profiles and log from the run. No workflow commits results or runs on ordinary pushes.

## Reading the numbers

- **Cold** uses distinct query strings that miss both application caches. PostgreSQL and the connection pool have already warmed up. **Warm** reuses a query embedding while invalidating the result cache. **Cached** repeats the identical query. **Small** uses warm recall for a 100-row tenant whose vectors are farther away than the large tenant's. Tables are analyzed before timing.
- **Save** times the Go store insert through database acknowledgement. It excludes HTTP, auth, enrichment, model latency and downstream indexing. A burst releases independent agents together against the same ten-connection pool. One third each perform a hybrid recall against 60 private rows, insert a note, or claim an uncontested resource. Timing includes pool waits. The burst tests contention, not sustained throughput.
- **Evolve** includes three new episodes and one explicit evolution turn, up to five times. Engines with RunUpkeep also time background pickup through queue drain, including ticker delays and a 25 ms observation interval. That path clears only the synthetic backlog in the isolated test database to model a settled catalog. Main at 1cc05a1de has no background worker.
- **Quality** compares semantic top 10 with an exact cosine sort for each tenant. Only two coordinates vary in this controlled ordering fixture. A separate 100-row account has two known superseded notes. Both exposure and missing labels are counted. This checks scope and ordering on one probe, not general relevance or production ANN accuracy.
- Percentiles use nearest rank. With fewer than 100 samples, p99 is the maximum. Allocations are process-wide Go malloc deltas. SQL counts include pgx query and batch statements, including transaction control, not database-internal trigger operations. Concurrent per-kind rows share one process and pool, so SQL and allocation counts appear on the aggregate row only.

## Local baseline

These runs used main at 1cc05a1de on a shared Apple Silicon Mac, Docker PostgreSQL 16 and pgvector 0.8.1 with a 4.2 GB tmpfs, 256 MB shared buffers and minimal WAL. The 1M run used 32 dimensions to limit memory pressure. Its timings cannot be directly compared with the two 512-dimensional runs. The samples are directional, especially the five evolution turns. Compare the proposed budgets against isolated p95, in milliseconds.

| Account | Samples | Cold <500 | Warm <100 | Cached <5 | Insert <50 | Mixed insert <50 |
|---|---:|---:|---:|---:|---:|---:|
| [10K](scale-10000.md) | 100 | 78.64 | 47.04 | 0.40 | 0.86 | 77.44 |
| [100K](scale-100000.md) | 20 | 1028.63 | 849.09 | 5.14 | 11.26 | 603.72 |
| [1M](scale-1000000.md) | 10 | 1820.60 | 2094.24 | 0.50 | 2.44 | 95.71 |

Each uncached recall used seven SQL statements, versus one on a cache hit. All three runs returned 10/10 exact matches for each probe and marked both historical notes as superseded. Mixed insert p95 exceeded 50 ms in every burst. The 100K run also had unusually high cached latency, which warrants repeating on an idle host. The pre-incremental evolution path compares a bounded shortlist of recent facts. Equal timestamps within seed batches can change which pairs it considers, so its SQL count is workload-dependent.

## Write reserve comparison

On a branch containing the search limiter from #521, run `bench/scale/reserve.sh` with the same disposable database URL, or select the reserve comparison checkbox on the workflow. This option always uses 10K rows, 512 dimensions, 210 agents and 20 connections. It compares no limiter with 15 search slots (five reserved) three times each, alternating the order between pairs. The script configures the engine directly and fails if the limiter is missing. Each burst uses a fresh test database. See the step summary or the printed local report path.

### Paired runner results

[CI job 161400293728](https://github.com/memrohq/memro/actions/runs/52194060931/job/161400293728) combined the #518 harness with #521 at b5e05a80. The comparison step passed. A subsequent formatting check failed in config/config.go. Each cell shows p95 in milliseconds for no reserve → five reserved connections.

| Trial | Recall | Save | Claim |
|---|---:|---:|---:|
| 1 | 309.8 → 300.1 | 105.7 → 99.4 | 105.4 → 104.1 |
| 2 | 302.8 → 291.1 | 94.0 → 98.3 | 103.9 → 100.9 |
| 3 | 316.2 → 292.2 | 99.4 → 95.3 | 102.3 → 106.5 |

Recall p95 fell in all three pairs. Save and claim results changed direction between trials. The 50 ms mixed-save target remains unmet. Keep the limit opt-in while investigating contention.

## Search isolation by memory owner

`SEARCH_OWNER_LIMIT` caps concurrent searches and memory graphs per server process. Zero (the default) disables the cap. A positive value shares an allowance across the identities of each organization. Personal identities in the default tenant each have their own allowance. Multiple server replicas enforce their limits independently.

For example, with `DB_MAX_CONNECTIONS=20`, `DB_WRITE_RESERVE=5` and `SEARCH_OWNER_LIMIT=3`, at most 15 searches pass the global gate at once. Any one organization can have three searches running or waiting at that gate. The server checks the owner allowance first, so the fourth request gets HTTP 503 with Retry-After immediately, even for a cached result. An admitted request waits at most once for a global slot and holds it across both the revision read and any retrieval. With only the owner cap configured, cache hits still bypass owner admission and only misses count. This protects capacity from bursts by individual owners. It does not reserve a connection for each owner or prevent many distinct owners from saturating the pool.

Compare peer latency and rejection counts under a skewed workload before enabling this setting. A burst with one search per owner cannot measure the effect of this cap.
