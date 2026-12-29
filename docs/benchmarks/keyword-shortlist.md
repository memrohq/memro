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

## Rank one under concurrent load

The ordinary mixed burst checks page size. This additional probe checks the
identity of the first result. One account has a backlog of deployment reports
and a single note about zirconium inserted last. Each wave invalidates that
account's cache and runs the same keyword search for `deployment zirconium`
alongside 70 hybrid recalls, 70 saves and 70 claims in 210 other accounts.
The next wave starts after all 211 operations finish. A missed target fails
the test after printing the latency and hit counts.

Run from `server` on a disposable database with `MEMRO_TEST_DATABASE_URL` set.
Keep the same scale test for each version. From this branch, the following
commands run the current engine and two historical versions without switching
branches. The original baseline is expected to fail the rank-one check.

```sh
(
  export SCALE_NEIGHBORS=210 SCALE_ROWS=12600 SCALE_DIMS=32 SCALE_SAMPLES=5
  export SCALE_AGENTS=210 SCALE_WRITE_RESERVE=5 SCALE_RARE_ROWS=100000 SCALE_WAVES=100
  go test -count=1 -run '^TestScale$' -v ./internal/scale
  tmp=$(mktemp -d) || exit 1
  trap 'rm "$tmp/engine.go" "$tmp/overlay.json" && rmdir "$tmp"' EXIT
  for rev in dbff454ba e50b0386f; do
    git show "${rev}:server/internal/engine/engine.go" > "$tmp/engine.go"
    printf '{"Replace":{"%s":"%s"}}' "$PWD/internal/engine/engine.go" "$tmp/engine.go" > "$tmp/overlay.json"
    go test -overlay="$tmp/overlay.json" -count=1 -run '^TestScale$' -v ./internal/scale
  done
)
```

`SCALE_ROWS` counts the background notes. `SCALE_RARE_ROWS` sets the number of
common matches in the foreground account. Each background account starts with
60 notes. The fixture uses a local embedding stub, PostgreSQL 17.12 with
pgvector 0.8.7, and 20 connections with five reserved from recall.

On the same M2, each version ran 100 waves against 100,000 common notes.
Foreground timings are p50 / p95 / p99 in milliseconds. Throughput includes all
operations during the waves and excludes fixture setup.

| Engine | Rank one | Foreground ms | Ops/s | Save p95 ms | Claim p95 ms |
|---|---:|---:|---:|---:|---:|
| Original e50b0386f | 0/100 | 247 / 321 / 341 | 881 | 41 | 44 |
| Reservation dbff454ba | 100/100 | 271 / 802 / 863 | 634 | 33 | 37 |
| Reservation with per-query planning | 100/100 | 236 / 361 / 422 | 904 | 39 | 41 |

Separate runs with PostgreSQL auto_explain reproduced the tail. The slowest
captured reservation plan used the tenant and agent index, estimated one row,
and discarded 100,000 notes in the rare lookup. With pgx QueryExecModeExec
for the multiword path, the slowest captured plan used the text index for
both lookups. Profiled foreground p95 fell from 800 to 352 ms. This trades
prepared plan reuse for planning with the current parameters. The ordinary
lookup still visited about 100,000 index matches. The single-word path keeps
its existing execution mode.

This is one repeated synthetic query, with a local server and varying host
load. It measures retention of one known answer under contention. It cannot
establish general retrieval quality or production latency. The original query
missed the answer faster, and the revised engine still exceeded 100 ms p95.
Background hybrid recall p95 was 217, 261 and 255 ms respectively. Save p99
was 69, 61 and 140 ms. The tail of write latency warrants further measurement.

### Write volume and tail latency

The rare probe prints `cluster_wal_bytes`, the change in PostgreSQL's write-ahead
log insertion position during the waves. Use an isolated PostgreSQL instance.
The value includes background maintenance and activity in other databases on
that instance. Fixture loading and the two measurement queries are outside
the timed operations and the reported pool acquisition counts.

A diagnostic replay traced connection acquisition for each of 7,000 saves.
On the reservation with per-query planning, 45 of the slowest 70 saves fell
in wave five. Among those 70, median acquisition took 156 ms and median
total time was 159 ms. Sampling database activity in a separate run found
access-counter updates waiting on WAL writes, as well as inserts waiting
for table extension. The slow waves varied between runs.

A disposable-database comparison retained all 71,200 access increments
(including warmups) and all 100 first-place matches in both cases.
With the standard indexes the burst generated 255 MB of WAL. Omitting the
two indexes on access count and last access time in a test database reduced
that to 48 MB. Save p99 nevertheless rose from 102 to 184 ms in that pair.
Lower write volume alone did not establish a latency improvement. No index
or server setting changed in Memro.
