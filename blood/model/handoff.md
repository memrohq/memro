# Ordered offline handoffs

Run `blood --frozen test -k handoff --show-output` in this directory with
the pinned verify dependency installed. From the repository root, run
`node blood/model/replay/handoff.mjs` with the CLI dependencies installed
to replay the ordering check on the Node routes.

One sender can publish two distinct notes for one resource. A second
session can receive the first pending note on a fresh grant. Release
without a receipt leaves the note pending. A receipt requires both the
live offer and the matching note. A successful receipt ends the lease.
Every accepted change updates the durable image, including the offer.
A restart restores that image.

| Storage | Property | States |
| --- | --- | --- |
| Previous single slot | Last accepted note is visible | 9 exhausted |
| Previous single slot | Oldest pending note is visible | 9 to first failure |
| Queue with receipts | Oldest pending note is visible | 18 exhausted |

The original sequence was publish one, publish two, claim as another
session. On 57dfc35c6d the receiver gets only note two. The old
`createCoordinator.handoff` in [local.js](../../cli/src/local.js) replaced
the map entry. The analogous `coordinate` in
[leases.blood](../coordinator/leases.blood) removed earlier pairs for
the path. The model retains this behavior as a negative control.

The bound covers delivery order before expiry. It makes no guarantee
that a receiver will eventually claim a resource. The separate lease ID
model covers replacement grants. The [coordinator tests](../../cli/test/local-durability.test.js)
exercise real process restarts, cleanup and stale receipts with both
engines. [Route tests](../../cli/test/offline-handoff.test.js) cover
capacity and receiving another sender's note while one's own is pending.
