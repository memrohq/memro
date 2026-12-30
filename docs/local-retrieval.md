# Local CPU retrieval check

This benchmark compares PostgreSQL keyword search and hybrid retrieval on
the same local server, with no generated answers or judge. It needs Python
3.10+, Node, Docker Compose, the LongMemEval S cleaned file and a compatible
server build with local initialization. Point `--cli` to the launcher from
PR #555 until that change lands. The model, tokenizer and container image
must be downloaded on first use.

```sh
MEMRO_LOCAL_IMAGE=memro-local:dev python3 cli/bench/local_retrieval.py \
  --data /path/to/longmemeval_s_cleaned.json \
  --cli /path/to/cli/bin/memro.js --questions 10 --wait 180 > local-retrieval.jsonl
```

The script creates a temporary Memro home and Compose project, disables the
OS keychain, clears hosted credentials and forces local CPU inference. It
provisions a separate synthetic personal identity for each question inside
that project. All memories are saved through the batch API. The script
removes its own test containers and volumes on exit. No question text,
answers, memories or credentials are written to the JSONL report.

## Method

Use the first N questions with marked evidence in the checked-in
`bench/longmemeval/subset_100.json` order. A user turn and its following
assistant turn form one memory, split at 9,500 characters. A mark on either
turn makes the exchange evidence. Match the original exchange text exactly.
Duplicate hits cannot earn extra credit. An automatically consolidated
memory can occupy a result slot but cannot earn credit for copying an
exchange inside a longer summary.

Both modes request ten hits with conflict resolution. Alternate the order
between questions. Report mean per-question recall of distinct evidence at
1, 3, 5 and 10, along with the fraction of questions with any evidence in the
top ten. The latter can hide missed parts of a multi-exchange answer.
Reject the comparison if any input lacks an embedding or a hybrid query
has no scored vectors.

First and immediate repeat timings include loopback HTTP and JSON decoding.
The first request uses a new question, not a cold operating system. Repeat
latency includes cache lookup and any invalidation from background work.
Record stage headers when available. The benchmark waits for the source
vectors, but consolidation and maintenance can still run. Timing quantiles
use nearest rank. With ten samples, p95 and p99 are both the maximum.

```sh
python3 -B -m unittest discover -s cli/bench -p test_local_retrieval.py
```

## Ten-question CPU run, 29 December 2026

All 2,338 exchanges had matching 384-dimensional vectors. Both modes
recovered the same mean share of evidence at ten. Hybrid found at least
one piece of evidence for an extra question, but missed some evidence on
two questions that keyword search covered completely. The small sample
does not establish a better default or measure generated answer quality.

| Metric | Keyword | Hybrid |
| --- | ---: | ---: |
| Evidence recall at 1 | 35.0% | 20.0% |
| Evidence recall at 5 | 61.7% | 43.3% |
| Evidence recall at 10 | 61.7% | 61.7% |
| Questions with a hit at 10 | 7/10 | 8/10 |
| Mean returned characters | 24,621.5 | 24,026.4 |
| First search p50 | 132.94 ms | 167.77 ms |
| First search p95 and p99 | 517.85 ms | 354.86 ms |
| Repeat p50 | 9.66 ms | 9.36 ms |
| Repeat p95 and p99 | 422.29 ms | 259.47 ms |

Eight immediate repeats per mode recorded cache hits. In hybrid first
searches the median keyword stage took 112.4 ms, embedding 23.3 ms, vector
lookup 3.5 ms and result loading 25.4 ms. Some stages overlap. The keyword
stage is the biggest measured contributor to median hybrid latency here.

Docker Desktop on a shared ARM64 Mac ran pgvector 16 and the pinned local
BGE small English Q8 model. The CLI was fee4be314. The server used 5493f1651
with the consolidation, embedding, lock and upkeep budget changes from
549581e38, dce343a6, f1fa24e06 and c63e7666. The indexing timeout was 180
seconds per question. After ingestion, indexing took 65.3 to 158.1 seconds
per question. Other work on the host varied during measurement.

PostgreSQL recorded zero deadlocks. Periodic log samples showed no upkeep
deadline failures but at least 190 warnings from the separate best-effort
save-time graph linker. Successful vector coverage does not prove graph
completeness. A preceding attempt without duplicate backfill suppression
or the upkeep time budget stalled at 111 of 239 vectors on question five
after 180 seconds. That incomplete comparison is excluded.

Recompute the table from the [per-question measurements](benchmarks/local-cpu-10.jsonl)
without starting Docker.

```sh
python3 cli/bench/local_retrieval.py --summarize docs/benchmarks/local-cpu-10.jsonl
```

## Five-question pilot, 28 December 2026

The ten-question run stopped after five completed questions because the
host ran low on disk. All 1,173 source exchanges had vectors and each hybrid
search returned ten scored hits. These five cases are too few to choose a
default ranker. The host also ran other work and the server logged two
upkeep deadlocks. Treat these as diagnostic timings, not production estimates.

| Metric | Keyword | Hybrid |
| --- | ---: | ---: |
| Evidence recall at 1 | 20.0% | 0.0% |
| Evidence recall at 5 | 53.3% | 26.7% |
| Evidence recall at 10 | 53.3% | 63.3% |
| Questions with a hit at 10 | 3/5 | 4/5 |
| Mean returned characters | 25,409 | 25,157 |
| First search p50 | 198 ms | 1,803 ms |
| First search max | 250 ms | 2,343 ms |
| Repeat p50 | 10 ms | 93 ms |
| Repeat max | 179 ms | 276 ms |

Hybrid found an additional question's evidence at depth ten but placed less
evidence near the top. Both modes missed the first question. Do not infer
answer accuracy from these retrieval metrics.

The pilot used Docker Desktop on ARM64 with pgvector 16, a local BGE small
English Q8 model (384 dimensions), CLI 865609734 and server 5493f1651 with
the consolidation and embedding changes from 549581e3 and 7d5271d1.
The pilot waited up to 150 seconds for indexing. Stage headers, complete
coverage checks and disk guards were added after the run. The harness now
requires 5 GiB free before starting and stops below 4 GiB during ingestion
and indexing. New runs also sample the test database’s cumulative deadlock
counter after each question. Older logs omit that field.
Check Docker VM free space separately. To recompute results from a partial
run without starting Docker, pass `--summarize local-retrieval.jsonl`.

| Question ID | Source exchanges | Keyword recall at 10 | Hybrid recall at 10 |
| --- | ---: | ---: | ---: |
| 0edc2aef | 239 | 0.0% | 0.0% |
| 10d9b85a | 234 | 100.0% | 50.0% |
| 1192316e | 234 | 0.0% | 100.0% |
| 129d1232 | 227 | 66.7% | 66.7% |
| 184da446 | 239 | 100.0% | 100.0% |

### Recover a failed teardown

If Compose cannot remove the benchmark stack, the runner prints the private
temporary directory to stderr. Keep its contents private. After Docker recovers,
set `root` to that exact directory and run the following in a subshell.

```sh
(
  cd "$root/.memro/stack" || exit 1
  project=$(python3 -c 'import json,re,sys; p=json.load(open("settings.json"))["project"]; sys.exit(1) if not re.fullmatch("memro-[0-9a-f]{16}",p) else print(p)') &&
    docker compose -p "$project" -f compose.json down --volumes
)
```

Only after this succeeds, remove the retained benchmark directory.
