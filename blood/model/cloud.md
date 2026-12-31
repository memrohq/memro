# Cloud lease model

Run in this directory with Blood 0.0.28.

```sh
blood pkg fetch
blood --frozen check
blood --frozen test --show-output -k cloud
```

Two sessions share an agent ID. A requests an exclusive path. B's path and
mode are fixed per run. The state stores remaining lifetimes, including
the lifetime calculated by A's in-flight heartbeat. One tick is half a
lease. Repeated requests renew live grants. A zero lifetime represents
an absent or expired grant.

## Properties

* Sessions cannot simultaneously hold incompatible live claims.
* A claim succeeds when the other grant has expired or is compatible, and
  fails while the other session holds an incompatible grant. Siblings,
  separate scopes and advisory holds exercise the positive cases.
* The control orders competing grants behind the heartbeat and checks
  the old deadline again at the point of renewal.

The model splits one heartbeat around a possible database wait. It treats
each claim as a single transition under the path locks. Exact exclusive
reclaim also writes the expired row, so it cannot pass the blocked writer.
A one-unit delay can still leave the requested extension live. Longer
delays that would exhaust the extension collapse to expiry. These bounds
exclude clock skew, an arbitrary number of holders, and overlapping
multi-statement operations other than the heartbeat schedule.

## Results

Each cell counts distinct states reported by verify for one exploration.
A witness ends that search early. All other cells exhausted the state space.

| B relative to A | Unordered heartbeat | Serialized with recheck |
| --- | ---: | ---: |
| Same path | 9 | 9 |
| Parent folder | 11, witness | 9 |
| Child file | 11, witness | 9 |
| Sibling | 21 | 21 |
| Same path in another scope | 21 | 21 |
| Shared on same path | 11, witness | 9 |
| Advisory on same path | 21 | 21 |

The negative cases assert the exact shortest trace for
[#661](https://github.com/memrohq/memro/issues/661). An unexpected
violation, a different trace or an incomplete proof fails the test.
The control checks a candidate protocol. A successful Blood test alone
does not establish which protocol the Go code implements.

## Replay on the Go store

At commit 47c26948a6, the relevant code is in
[coordination.go](../../server/internal/store/coordination.go) and
[resource_holds.go](../../server/internal/store/resource_holds.go).

1. **ClaimA, Tick.** Call Store.ClaimLease with a one-second deadline.
   Lock the lease row in a separate transaction with SELECT FOR UPDATE.
2. **StartBeat.** Before expiry call Store.HeartbeatLease for one minute.
   Observe the blocked UPDATE via pg_blocking_pids. PostgreSQL fixes
   NOW() at transaction start.
3. **Tick, ClaimB.** After the old deadline, call Store.ClaimLease for
   the parent or child, or Store.HoldResource for a shared exact hold.
   The read sees the previous committed row and considers it expired.
4. **CommitBeat.** Release the row lock. The UPDATE still uses the earlier
   NOW(). Count unreleased live leases and shared intents in this scope.

On a fresh migrated PostgreSQL 17 test database, all three schedules
produced **two incompatible live holders**. No timestamps were edited.
The replay uses the store's real claim and heartbeat methods. The
separate server regression should exercise both successful and rejected
renewals without relying on the model to execute Go.
