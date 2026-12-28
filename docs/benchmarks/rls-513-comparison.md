# RLS cost comparison (#513)

The baseline and RLS run use the same scale harness, current-main base `1a0a46b51`, 512 dimensions, 210 agents and 100 samples per stage. The baseline was measured on current main without the #513 worktree changes; the RLS reports include those changes. Times are milliseconds.

| Memories | Stage | Baseline p50 | Baseline p95 | RLS p50 | RLS p95 | p50 change | p95 change |
|---:|---|---:|---:|---:|---:|---:|---:|
| 10k | cold recall | 39.388 | 70.602 | 44.503 | 47.695 | +13.0% | -32.4% |
| 10k | warm recall | 47.561 | 87.964 | 44.590 | 47.131 | -6.2% | -46.4% |
| 100k | cold recall | 241.515 | 285.507 | 256.618 | 420.514 | +6.3% | +47.3% |
| 100k | warm recall | 240.342 | 268.152 | 253.086 | 495.017 | +5.3% | +84.6% |

Median recall latency changed by -6% to +13%. The 100k p95 increased by 47% cold and 85% warm in this run; the 10k p95 decreased. The RLS wrapper adds per-query transaction and scope-setting work (recall SQL/op rose from 7 to 28). These are single 100-sample runs on a local database, so the p95 spread should be rechecked on a production-like host before treating it as a stable cost estimate.
