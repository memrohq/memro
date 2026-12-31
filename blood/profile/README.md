# Offline recall and durability profile

This is an experiment for [#745](https://github.com/memrohq/memro/issues/745) against `a59347e85a`. The experimental patch applies to a copy of the Blood source. No product path loads it. The [recorded run](mac-arm64.jsonl) contains aggregate measurements only.

## Reproduce from the repository root

Use Node 24, Blood 0.0.28, Git and, for resource sampling on macOS, Python 3. Keep at least 2.5 GiB available. Each coordinator runs in a disposable home on an assigned loopback port. The driver validates the child PID, port and token before sending a request. No cloud credentials, downloaded model or existing user store are needed.

```sh
set -eu
df -h /
test "$(df -k / | tail -1 | awk '{print $4}')" -ge 2621440
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export MEMRO_BLOOD_TEST_BINARY="$tmp/baseline"
(cd blood/coordinator && blood pkg fetch && blood --frozen build --release -o "$MEMRO_BLOOD_TEST_BINARY")
# Run without PROFILE_CANDIDATE to measure the two baselines first.
node blood/profile/run.mjs
df -h /
test "$(df -k / | tail -1 | awk '{print $4}')" -ge 2621440
mkdir "$tmp/src"
git -c core.autocrlf=false archive HEAD:blood/coordinator | (cd "$tmp/src" && tar -xf -)
git show HEAD:blood/profile/candidate.diff | (cd "$tmp/src" && git apply --no-index -)
export PROFILE_CANDIDATE="$tmp/prototype"
(cd "$tmp/src" && blood pkg fetch && blood --frozen test && blood --frozen build --release -o "$PROFILE_CANDIDATE")
node blood/profile/run.mjs
```

## What the numbers mean

* Each row uses a fresh SQLite store. One driver issues simultaneous authenticated HTTP requests. Each client does one request per wave. Each recall mode gets one warmup and three waves of varying queries. Writes get one wave per operation. Timings include queuing, transport and JSON decoding. Percentiles use nearest rank. There is no latency gate.
* For hybrid recall a disposable Node source copy substitutes a constant unit vector at the worker's embedder call. Blood gets the same vector by POST. Node uses its real queue, cached vectors and ranking. `hybrid` includes all requests, `hybrid_only` counts only semantic replies. The original coordinators handle the separate keyword and write runs with embeddings disabled.
* On Darwin the sampler polls the child every 5 ms. `peak_rss` and `disk_read` are resident bytes and the per-wave change in `ri_diskio_bytesread`. Cached pages may produce zero physical I/O. SQL payload is calculated separately. Scoped queries see 100 project and 50 global rows less two retired notes. The one exported row is outside this scope. Node loads the vector index in warmup.
* Six forced restarts per row check claim, save, handoff, takeover, release and another burst interrupted at the first save acknowledgment. Recovery runs from relaunch through an authenticated read of active leases. The driver accounts for buffered successful replies and allows unacknowledged commits. It checks every acknowledged ID, content and project, handoff summaries and receipts, original notes and vectors, and SQLite integrity. SIGKILL does not simulate power loss.
* The prototype retains one project visibility mask, count and average document length. It bypasses reuse on validity windows and invalidates on append. Both token indexes update after commit. SQLite supplies the actual keys in note order, including gaps. The second query requests vectors in batches of up to 400 visible keys. All visible candidates remain eligible, including “two wheels and pedals” for “bicycle”.
* Each comparison checks whole ordered responses against stock Blood for 30 hybrid scope/query combinations plus all keyword waves. The four-client CI smoke run also checks missing, short and wrong-version vectors, expiry, incompatible query profiles and post-append recall. It skips resource sampling. Timing variability, synthetic data and a single machine limit generalization.
