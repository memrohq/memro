# Migration-number claims

[Issue #702](https://github.com/memrohq/memro/issues/702) models the
shared migration numbers in [#689](https://github.com/memrohq/memro/issues/689).
The key is the migration stream and integer prefix. Two different SQL
suffixes with the same prefix compete for one slot. No migrations or live
claims are created.

From this directory with Blood 0.0.28, run

```sh
blood pkg fetch
blood --frozen check
blood --frozen test --show-output -k migration
```

Two agents inspect the next two numbers in one stream. Both may plan the
same number. Reservation must check availability again while serializing
the write. The winner receives a generation token. The loser can inspect
again. A release or merge must present the current owner and token before
expiry. Release makes a number reusable. Merge permanently consumes it.

Each grant lasts two ticks. The model explores up to two generations per
number, including a delayed first-generation merge from the same owner.
The generation cap bounds exploration and does not specify a retry limit.
Progress, schema compatibility, merge ordering, crash recovery and the
implementation of the atomic write are outside this safety check.

| Starting condition | Distinct states exhausted |
| --- | ---: |
| Both numbers available | 1,028 |
| First number permanently set aside | 64 |

No two live promises can refer to one number. Each agent's live promise
must match the authoritative owner, generation and lifetime. A stale finish
cannot invalidate a replacement. The controls require these exact failures.

1. Disable the atomic recheck. Both agents inspect the same number before
   either reserves it. Both receive a grant in four steps.
2. Disable finish validation. One agent reserves, releases and reacquires
   the number. Its delayed original merge consumes the replacement in six
   steps, counting both inspections.

The existing coordination model job also runs these tests. They check a
proposed protocol only. Manual number reservations remain in effect.
