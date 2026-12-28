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
  --cli /path/to/cli/bin/memro.js --questions 10 > local-retrieval.jsonl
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
1, 5 and 10, along with the fraction of questions with any evidence in the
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
requires 3 GiB free before starting and stops below 2 GiB during indexing.
Check Docker VM free space separately. To recompute results from a partial
run without starting Docker, pass `--summarize local-retrieval.jsonl`.

| Question ID | Source exchanges | Keyword recall at 10 | Hybrid recall at 10 |
| --- | ---: | ---: | ---: |
| 0edc2aef | 239 | 0.0% | 0.0% |
| 10d9b85a | 234 | 100.0% | 50.0% |
| 1192316e | 234 | 0.0% | 100.0% |
| 129d1232 | 227 | 66.7% | 66.7% |
| 184da446 | 239 | 100.0% | 100.0% |
