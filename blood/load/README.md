# Offline coordinator load test

With Node 24 on Windows, macOS or Linux, run `node blood/load/run.mjs` with both binary variables unset. This uses concurrent clients in one Node process and the Node coordinator. The output labels the driver as `node-inline`. Only compare times with the same driver. The historical measurements below used a separate Blood process per agent (`blood-process`). The test controller and post-run SQLite audit still use Node.

For the original comparison, from the repo root on macOS or Linux with Node 24 and Blood 0.0.28, use a scratch directory and absolute binary paths.

```sh
scratch=$(mktemp -d)
export MEMRO_LOAD_AGENT="$scratch/agent" MEMRO_BLOOD_TEST_BINARY="$scratch/coordinator"
(cd blood/load && blood pkg fetch && blood --frozen build --release -o "$MEMRO_LOAD_AGENT")
(cd blood/coordinator && blood pkg fetch && blood --frozen build --release -o "$MEMRO_BLOOD_TEST_BINARY")
node --test blood/load/retry.test.mjs
node blood/load/run.mjs
```

The Experimental Blood workflow runs the same native clients on Windows x64 and macOS arm64. To repeat it locally on Windows, use the same two build commands in their respective directories with absolute `.exe` output paths. Set `MEMRO_LOAD_AGENT` and `MEMRO_BLOOD_TEST_BINARY` to those paths in PowerShell and run `node blood/load/run.mjs` from the repository root.

Check `memoryMethod` before comparing `peakKiB`. Windows reports the lifetime peak working set, including startup, queried once outside the timed burst. macOS and Linux sample RSS during the test. Compare memory numbers only within the same method.

Optional filters are LOAD_ENGINE=node or blood and LOAD_COUNT=10, 30 or 100. Each group uses a new temporary home and an ephemeral loopback port. Agents wait at a barrier, then claim independent paths, save a note, hand off, take over in another session, recall the note and release with the receipt. The runner kills the coordinator after the replies and checks SQLite integrity, acknowledged IDs and contents, duplicates, live leases and unconsumed handoffs. Exit codes 11 through 16 identify the failed step in that order. No model, cloud account or AI tokens are needed.

Both load drivers include queue waits in operation latency. They retry the identical request only for HTTP 503 `queue_full` with `accepted: false` and a numeric `Retry-After` in seconds. Each request has at most eight retries. All waits, attempts and any read-back share a 30-second operation budget. On `outcome_unknown`, a save needs a matching `save_id`, project and content on read-back. The driver checks an echoed lease against active claims, but an absent lease cannot prove a handoff or release. Missing receipts fail the run without resubmitting the mutation.

One Apple Silicon macOS run with Node 24 and Blood 0.0.28 produced the accompanying JSON lines. The coordinator was built from #718, whose changes affect the separate MCP client. Wall time excludes startup and the post-run audit. Per-operation elapsed times include waiting for the coordinator. Median and p95 use nearest rank. RSS is sampled for the coordinator alone before, every 50 ms during and after the burst. Peaks can be missed.

| Agents | Node ms | Blood ms | Node peak KiB | Blood peak KiB |
|---:|---:|---:|---:|---:|
|10|280|354|66048|6704|
|30|916|1283|68720|7216|
|100|2765|4078|75872|7952|

All 280 saves survived. No agent failed and no lease or handoff remained. Blood used less memory and took longer in these runs. At 100 agents its save and handoff p95 were both above 1.3 seconds. This measures independent work under load. It cannot show whether people or AI agents follow warnings.
