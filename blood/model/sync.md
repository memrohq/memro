# Local sync models

[Item 18 design](https://github.com/memrohq/memro/issues/659#issuecomment-8244784036)
covers one owner's machines. These tests run entirely as Blood state
transitions. From this directory with Blood 0.0.28, run

```sh
blood pkg fetch
blood --frozen check
blood --frozen test --show-output -k 'local sync'
```

The existing coordination job runs the complete package, including the
deterministic replays. Counts are distinct states within each exploration.
A control stops at its first failure.

| Guarded exploration | States | Safety property |
| --- | ---: | --- |
| Single authority | 432 | A cached grant cannot authorize a disconnected, revoked, expired or replaced holder |
| Two edits at the same base revision | 162 | Both versions survive, one effect per device operation |
| Edit and delete at the same base revision | 162 | The deletion stays visible as a tombstone in either order |

## What the replays check

- One desktop and one laptop contend for a single normalized path. The
  authority permits two grants per epoch, two ticks per lease and one
  restore. A delayed request retains the original laptop token. A restore
  reuses serial numbers only in a new epoch and blocks new grants until
  reconciliation. The second project's desktop claim is independent.
- One note starts at revision zero. Each device submits operation number
  one. The laptop can queue offline. Sharing starts off, revocation
  drops staged access, and a retry after a lost reply retrieves the
  existing receipt. The desktop can commit between send and commit.
  A stale edit following deletion gets a receipt without restoring text.
- Authority crashes discard pending writes and replies. Replica crashes
  discard staged reads and replies. Durable outbox work survives. The
  journal, sequence and receipt commit together. Replica state and cursor
  commit together. Tests interrupt each side before and after its commit
  and check the replica against the journal prefix at its durable cursor.
- The two-project replay reuses device, operation and note identities.
  It interleaves separate histories, attempts cross-project operations
  and revokes access to only one project. One ends with both siblings
  and the other with a tombstone.

## Negative controls and limits

Disabling generation checks permits a five-step stale renewal after expiry
and reacquisition. Acknowledging a staged write permits a four-step receipt
without a commit. Accepting arbitrary sequence numbers permits a six-step
duplicate application. Tests require those exact witnesses and separately
replay a gap where event two arrives first.

The checks assume atomic storage commits, a trusted authority clock and
correctly identified devices. They cover safety within these bounds.
They do not establish eventual delivery, real disk durability, transport
security, clock skew handling or correctness of a future implementation.
The [handoff model](handoff.md) covers FIFO offers and receipts separately.
