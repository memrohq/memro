# RLS cost comparison (#513)

The baseline and RLS run use the same scale harness, current-main base `1a0a46b51`, 512 dimensions, 210 agents and 100 samples per stage. The baseline was measured on current main without the #513 worktree changes; the RLS reports include those changes. Times are milliseconds.

| Memories | Stage | Baseline p50 | Baseline p95 | RLS p50 | RLS p95 | p50 change | p95 change |
|---:|---|---:|---:|---:|---:|---:|---:|
| 10k | cold recall | 39.388 | 70.602 | 52.042 | 72.420 | +32.1% | +2.6% |
| 10k | warm recall | 47.561 | 87.964 | 51.900 | 78.576 | +9.1% | -10.7% |
| 100k | cold recall | 241.515 | 285.507 | 302.444 | 442.583 | +25.2% | +55.0% |
| 100k | warm recall | 240.342 | 268.152 | 240.212 | 361.549 | -0.1% | +34.8% |

The first RLS implementation wrapped each statement in its own transaction. `RLSPool.Within` now shares one transaction across the multi-statement result phase, and the identity-only revision lookup stays outside RLS. Recall SQL/op fell from 28 to 16 (43%) while remaining above the baseline 7. This single 100-sample run still shows higher recall latency, especially at 100k; repeat the paired benchmark on a production-like host before treating these local timings as a stable cost estimate.
