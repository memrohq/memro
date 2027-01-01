# Local endurance and retrieval checks

Use Node 24 or newer with SQLite. Run commands from the repository root. Keep machine load, power settings and checkout revision consistent across timing comparisons.

## Ten-session endurance

```sh
node cli/bench/endurance/soak.mjs --out /path/to/new-report
node cli/bench/endurance/soak.mjs --out /path/to/new-smoke --seconds 12 --interval 1000 --restart-every 3
```

The default run takes 24 hours. Every ten seconds, ten simulated client sessions contend for one file on an isolated loopback coordinator. Each round checks one grant, nine refusals, a keyed save, an idempotent replay, search in two projects, handoff, rejection of a stale release, and final release. Every 360 rounds the supervisor kills its own coordinator just after acknowledgement, compares the entire SQLite store with all receipts, restarts it and checks that the original lease still blocks the other session. It checks the store again on exit.

Read `progress.json` in the new output directory. To stop early create an empty `STOP` file there. A stopped run exits nonzero. Long gaps and less than 99% of scheduled rounds fail the full run. A stale running report cannot establish success. The run stops below 2.5 GiB of available disk space. Temporary homes are removed on normal shutdown. This checks a single machine and synthetic clients. It does not exercise the account board or a hosted database.

The report includes peak request times by route, the first request failure, the supervisor's maximum event loop delay and the number of receipts checked on disk. A request exceeding ten seconds fails the run. On failure the supervisor attempts a final disk audit and records any audit error separately. Preserve the entire report and start a new run in a new directory.

## Windows hook experiment

In PowerShell, supply an unused executable path in a temporary directory.

```powershell
$client = Join-Path $env:TEMP ("memro-probe-" + [guid]::NewGuid() + ".exe")
go build -trimpath -ldflags "-s -w" -o $client cli/bench/endurance/windows/client_windows.go
if ($LASTEXITCODE -eq 0) { node cli/bench/endurance/windows/measure.mjs $client 30 }
Remove-Item -LiteralPath $client
```

The comparison alternates a full Node launch and a fresh native client talking to a single warm, serial Node worker over a Windows named pipe. Both use the checkout's real Codex policy with temporary offline settings and a running coordinator. The worker accepts only the benchmark session, directory and supported events. Each event gets a warm-up, and the timer includes process launch and output closure. A blocked edit must be denied by both paths and the retry must produce a real lease. Missing completion events fail the run.

This is an isolated experiment. **Do not register the probe as a hook.** It exits on a missing worker. Production use needs live session and environment handling, safe fallback, concurrent requests and parity across all adapters. No installed hook or user configuration is changed.

## Coding recall

Use an authorized GitHub dump in the format of `bench/github_history/fetch.py`. The Go fixture runs the connector's renderer and chunker. Keep input and output files outside the repository. The chunk file can contain private text.

```sh
(cd server && MEMRO_GITHUB_DUMP=/path/to/input.json MEMRO_GITHUB_CHUNKS=/path/to/new-chunks.jsonl go test -count=1 ./internal/connectors -run '^TestGitHubDumpChunks$')
node cli/bench/endurance/coding.mjs --chunks /path/to/new-chunks.jsonl --strict
```

By default the scorer uses the 30 existing repository questions. For independent evaluation pass `--questions /path/to/held-out.json` with unique IDs, questions and evidence arrays of issue or PR numbers from the same repository. Only connector chunks are indexed. Output contains aggregate counts. A hit means any labeled source occurs in the first k chunks. Strict mode requires evidence for every question and at least 95% hits in the top three. These results do not measure answer accuracy.
