# Windows prompt hook latency (R8)

This measures the full `UserPromptSubmit` hook with the same status, inbox,
plan, and deterministic cloud active-claims work in both arms. The only
difference is whether cloud conflict scan scheduling is enabled. Each group
has 3 warmups and 30 measured prompts. After the first warmup, the runner waits
for its detached scan to finish so the measured steady-state hook calls do not
compete with the intentionally out-of-process Git worker. The first warmup
still exercises worker startup. This is a local Windows measurement with Node
v26.13.1, not a cross-machine claim.

Reproduce from the repository root in PowerShell:

```powershell
$stateDir = Join-Path $env:TEMP 'memro-r8-latency-state'
node bench/coordination/prompt-latency-windows.mjs --samples 30 --warmups 3 --state-dir $stateDir --out bench/runs/coordination/20261208-r8/prompt-latency.json
```

| Other live agents | Scan scheduling | Samples | p50 ms | p95 ms | Min ms | Max ms |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 0 | Off | 30 | 499.23 | 1570.51 | 187.64 | 1602.50 |
| 0 | Detached | 30 | 233.47 | 502.95 | 177.30 | 524.26 |
| 2 | Off | 30 | 254.77 | 504.97 | 199.52 | 618.80 |
| 2 | Detached | 30 | 253.49 | 491.37 | 176.91 | 493.04 |
| 5 | Off | 30 | 199.09 | 403.32 | 166.50 | 429.83 |
| 5 | Detached | 30 | 202.47 | 417.00 | 174.46 | 425.09 |

The observed p95 change (detached minus off) was -1067.56 ms at 0 agents,
-13.60 ms at 2 agents, and +13.68 ms at 5 agents. The 0-agent off arm had a
large isolated outlier; p50 changed by -265.76, -1.28, and +3.38 ms respectively.
This run shows no positive p95 overhead above 100 ms. Re-run on the target
machine when comparing absolute hook latency; Windows scheduling noise was
substantial in the off arm.
