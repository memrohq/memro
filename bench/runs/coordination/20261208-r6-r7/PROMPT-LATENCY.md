# Windows prompt hook latency (R6–R7)

This measures the full `UserPromptSubmit` hook, including local status work and
the cloud active-claims request, not only `detectConflicts()`. The harness uses
local Git worktrees and a deterministic cloud response; it does not invoke a
real server or real agent. Values are milliseconds on Windows with Node v26.13.1.

Reproduce from the repository root with:

```powershell
$stateDir = Join-Path $env:TEMP 'memro-r6-r7-latency-state'
node bench/coordination/prompt-latency-windows.mjs --samples 10 --warmups 2 --state-dir $stateDir --out bench/runs/coordination/20261208-r6-r7/prompt-latency-final.json
```

| Other live agents | Samples | p50 | p95 | Min | Max |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 10 | 1763.57 | 2577.05 | 1335.21 | 2577.05 |
| 2 | 10 | 2129.90 | 3013.97 | 2004.39 | 3013.97 |
| 5 | 10 | 2778.13 | 4971.57 | 2217.87 | 4971.57 |

The full-hook p95 exceeds two seconds in all three groups, and worsens with five
peers. This is a measured performance loss against the earlier sub-two-second
hook target; the detector scan is separately capped at 1.5 s. The sample set is
local and modest; treat it as a regression measurement for this machine, not a
cross-machine performance claim. The detector stops checking peers at its
deadline, retains conflicts already found, and logs skipped peers locally.
