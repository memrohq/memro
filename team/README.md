# Offline teams (experimental)

Foreground-only companion for [#706](https://github.com/memrohq/memro/issues/706#issuecomment-8246154294).
It assumes a trusted host and an untrusted LAN. Everyone uses one project and one
offline coordinator. The existing Node default and standalone Blood engine
continue listening on loopback. A separate prebuilt Memro executable handles
TLS 1.3 with Go's standard library. Users need neither Go nor the other engine.
There is no discovery, automatic enrollment or service installation.

## Boundary for review

* The host explicitly chooses one assigned RFC 1918 IPv4 address and a port.
  No wildcard, public interface, default address or alternate bind. The
  default protocol shares claims only. The optional [ticket board](#ticket-board)
  adds approved project metadata. The coordinator dashboard stays local.
* The host checks its local coordinator's nonce proof and offline mode on the
  same connection it uses for each operation. The local bearer never leaves
  loopback. No redirects, proxy environment or generic HTTP forwarding.
* Both sides use fresh, in-memory device keys. The host approves a specific
  device fingerprint and alias. A private, single-use invitation pins the
  host identity. A short-lived ticket is bound to the enrolled certificate
  and project. Pair again after expiry, revocation or restart.
* In the default mode a member can acquire and release its own exclusive file or directory
  claims, check overlap, and list team grants. Shared fields are the project,
  relative path, alias and expiry. Names and paths can be sensitive. Local
  holds can block a path without disclosing the holder or other private data.
  Never forward notes, intent text, messages, handoffs, credentials, file
  contents, absolute paths or arbitrary coordinator responses.
* Every participant must use the same project ID and case-sensitive relative
  paths. An unavailable authority cannot grant permission. Do not edit
  without a current confirmed claim. This version is cooperative, with no
  transparent interception of edits or automatic fallback to a local grant.
  A lost reply means stop and pair again. Never replay queued operations.
* The [bounded team model](../blood/model/team.md) explores conflicting
  grants, revocation, replay, partitions and crash boundaries. Longer-lived
  membership, automatic hook routing, persistent invitation recovery and
  cross-network sync are outside this first version.

## Try it

Use the matching `memro-team-<runner>` artifact from the **Offline team
claims** workflow on this reviewed commit. Check the included SHA256SUMS
against the downloaded binary and make it executable on Unix. This is a
test build. Neither engine starts the helper automatically.

1. On the host, use a dedicated offline profile with this version of Node
   Memro (`memro connect --offline`, then `memro local on`) or standalone
   Blood (`memro-blood --init`, then `memro-blood --offline`). Keep that
   profile offline. The coordinator stores normal claim history locally.
   Run the helper with the same `MEMRO_HOME` if set. Older builds without
   the offline health signal are refused.
2. Pick the host's actual LAN IPv4 address, an unused port above 1023, and
   an opaque project ID. On the host run
   `memro-team host --listen 192.168.1.10:54903 --project shop`.
   Only peers in that interface's private subnet are admitted. Allow the
   chosen port on your private firewall only. Never forward it on a router.
3. On another device on that subnet run
   `memro-team join --address 192.168.1.10:54903 --project shop`.
   The joining machine only needs the helper. Verify the displayed device
   fingerprint with the host in person or over an authenticated channel.
4. In the host terminal enter `invite ada DEVICE_FINGERPRINT`. Give the
   resulting line privately to Ada to paste into the waiting client. It pins
   the host certificate and expires after one use, ten minutes or three
   incorrect codes from that device. Keep invitations out of shell arguments,
   screenshots and shared terminal logs. Repeat with a different alias for
   each device, including any host user who wants to join.
5. Enter `claim src/main.go` on one client, then `claim src` on the other.
   Expect `granted` then `blocked`. A blocked claim or check can include a
   `blocked_by` entry with the same relative path, device alias and expiry
   visible in `active`. A private local hold or an unconfirmed lookup stays
   anonymous. Either way, wait and retry. An expiry time is never a grant.
   Use `active` to see shared claims,
   `check src/main.go` to confirm ownership and `release src/main.go` to
   let the second client retry. Only edit with a confirmed live grant.
   Reissue the claim before the displayed expiry to renew (up to 60 seconds).
   Keep clocks synchronized. Check alone never acquires a claim.

### Limit a project to five devices

If ten people share the Wi-Fi, invite only the five devices you verified.
On the host, enter `members` to see paired devices, pending invitations and
UTC expiry times. A pairing identifies one device for this session. It does
not prove who is using it or whether it is currently online.

Enter `lock` to cancel all pending invitations and prevent new ones. Check
the printed roster against your five aliases. Use `revoke ada` to remove an
unexpected device, even while locked. Locking keeps existing pairings until
they expire and does not renew them. Use `unlock` to issue fresh invitations
when needed. Cancelled invitations stay invalid. The host alone has these
controls. A restart always starts a new invite-only session.

### Removing access

Use `revoke ada` to revoke one device or `quit` to stop. Each request uses a fresh mutual
TLS connection. Revocation denies further requests immediately and attempts
to release the device's grants. On disconnect, failed release or host exit,
outstanding claims may still block for up to 60 seconds. Quit closes the LAN
listener. Start a new host after an interface change or 24 hours. Re-pair
after ten minutes, a lost reply, or restart. Keys are never persisted. Only if the host confirms it could not write
the pairing checkpoint can you type `retry` in the same terminal after
storage recovers. The original invitation must still be valid. No automatic
retries. If the checkpoint outcome is uncertain, the board stops and
you must pair again after restart.
A coordinator outage stops grants. A host restart invalidates all tickets.

Use lowercase ASCII letters, digits, underscores and hyphens for IDs and
aliases, starting with a letter (32 characters max, projects exclude
`agents` and `plans`). Choose one spelling for each path. Use forward
slashes and ASCII letters, numbers, dots, underscores and hyphens within
components. No absolute paths, traversal or `.git`. One host supports 16
devices with 32 live claims each. This does not resolve symlinks or case
aliases. Local hooks on other devices do not participate automatically.

## Ticket board

Use one trusted host per project and a private working directory outside the
repository. These commands use the same helper as the claims-only walkthrough.
They do not need a connected account, a cloud service, a model or a new port.

### Review a proposed plan locally

```sh
memro-team plan --goal "Build a secure login page" --owners ada,ben,cam,dan,eve --project shop --out login.json
memro-team preview login.json
memro-team preview login.json --html draft.html
```

This writes a new, editable draft. Before hosting, edit its placeholder paths
to match the real repository, check owners and acceptance criteria, and read
the preview. Add a reviewer or viewer to the `People` object, for example
`"lee": "reviewer"`. The host can review without a second device.

A login draft gives the form, password verification, session handling,
endpoint and browser test one owner each. The endpoint waits for verification
and session handling. The browser test waits for the form and endpoint.
For other goals the planner proposes a contract, implementation, integration
and journey test. Separate additional outcomes with semicolons. Owners rotate
in the order given. This is a deterministic template, with no code inspection.
Keep the independent `Required` list intact when editing the tickets. Validation
checks missing IDs, sign-in prerequisites, duplicate titles, overlapping paths,
invalid owners, unknown dependencies and cycles. It cannot establish that a
test really passed, or infer an omitted requirement outside the template.

### Host and pair

Start the dedicated offline coordinator as described above. Hosting with
`--board` approves this plan and explicitly shares the project goal, ticket
titles, checks, paths, assignments, dependencies, evidence labels, roles,
device aliases, enrollment status, expiry and recent project events with
**every paired member**. Review that data first. Keep credentials, private
notes and sensitive text out. Nothing starts automatically.

```sh
memro-team host --listen 192.168.1.10:54903 --project shop --board login.json
```

Members use the normal `join` command. Verify the human and the displayed
fingerprint through a trusted channel, then use `invite ada ada-laptop FINGERPRINT`
on the host. Repeat for each device. Host-approved names are local labels,
not authenticated accounts. Only the host can assign a device to a person.
The host can `lock` enrollment, `revoke ada-laptop`, or `suspend ada` to
invalidate all her devices and pending invitations. `restore ada` requires
new pairing. Pairing still expires after ten minutes. No device key is saved.

| Who | What they can do |
| --- | --- |
| All paired members, including viewers | Read `board`, `coverage`, `network`, `activity`, `active` and `check PATH`. Each request fetches current host state. |
| Worker | Start, renew, pause and submit their own tickets from the device that started work. |
| Reviewer | Approve work or request changes. Reviewers cannot own work. |
| Host | Manage membership, assign ready or blocked tickets, review work, export a snapshot. |

### Run one ticket

1. Read `board` for IDs and revisions, and `coverage` for acceptance criteria.
   A blocked ticket lists the prerequisites still awaiting approval, with each
   current owner and stage. If its owner is suspended, the board also explains
   how the host can unblock it. Private HTML exports show the same information
   at the time of export.
   The host can use `assign form v1 ben` to change an owner. Refresh after
   changes. Stale revisions are refused.
2. For an unchanged plan, Ada enters `start form v1`. Only a confirmed
   `granted` reply permits editing the returned path. The coordinator checks
   competing directory and file claims. Manual claim and release are disabled
   in board mode. A second device must wait even if it belongs to Ada.
3. Enter `renew form v2` before expiry (at most 60 seconds). Stop editing on
   disconnect, uncertainty or expiry. Use `pause form v2` to give up the claim
   or `submit form v2 test-login-42` to release it and request review.
   Use a short `pr-`, `commit-` or `test-` reference. No command is executed.
4. The host or reviewer verifies the result independently, then enters
   `approve form v3` or `changes form v3`. Dependencies unlock only after
   approval. The host can use `export progress.html` for a new private,
   read-only Kanban snapshot. Snapshots are never served or automatically
   updated. Revoking a member cannot recall an existing copy.

### Recover an interrupted edit

After a host restart, expiry, revocation or suspension, a ticket may return to
ready with unfinished edits. A plain `start` then returns `check prior work`
without a grant. Read `board` for the path, revision and last editor when
known. Ask the prior worker about their worktree. Inspect tracked, staged and
untracked changes, including any changes on another machine, and agree how
to preserve them. If you cannot account for the work, stop and ask the host.

Once checked, the assigned worker can enter e.g. `start form v5 checked`.
Wait for a fresh grant. The prior lease can still block you. The confirmation
is recorded in activity and applies only to that revision. It is a human
attestation. Memro does not read, back up or transfer files. An explicit
pause or return for changes ends the interrupted-edit check. If activity
has rolled off and the host cannot tell what happened, it asks again.
Use an updated host and client for this check.

This is one authoritative board. Clients request fresh views and submit
changes over mutually authenticated TLS. They do not queue offline writes
or synchronize with cloud tasks. A successful update checkpoints the plan,
owners, reviews, suspensions and last 256 activity events beside the plan in
`login.json.state`. Keep this file private. The host trusts its local disk.
After restart, pair again and reacquire claims. In-progress work returns to
ready. The original grant may still block for up to 60 seconds. A corrupt
checkpoint or changed plan stops loading. To use a revised plan, create a
new file and review it separately. Use `quit` for normal shutdown.

Keep the plan and checkpoint on the host's local disk. The host holds an
exclusive operating-system lock on an empty `login.json.lock` file. Leave the
file in place. Normal shutdown and process death both release the lock, so
a replacement host can reopen the board without deleting anything.

Older hosts created a **directory** at that path. If you see a legacy lock
error, first confirm the old host has stopped. Only then remove the empty
directory. To downgrade, stop all hosts before removing the empty lock file
so the older host can create its directory. Never remove a live host's lock.

## Development checks

From `team/`, run `go test -race ./...` with `TEAM_NODE` and
`TEAM_BLOOD_BINARY` set to absolute paths to Node 24 and the built Blood
coordinator. CI sets both. Each engine runs in a disposable home with an
empty executable search path and ephemeral loopback listeners. The tests
exercise the actual TLS transport without opening a LAN port. The production
address and subnet policies are tested separately. Use
`go build -trimpath -o memro-team .` for a local development build.

Run `go test -v -count=1 -run '^TestConcurrentTeams' .` with the same two
environment variables to replay the 5, 10 and 16 device cases. Check that
neither engine was skipped. Each case races independent paths, releases them,
then races identical or nested paths and revokes the winner. The next owner
must retain its grant after a late release from the revoked device. At the
16-device limit, a seventeenth invitation must fail. Timings include loopback
TLS and coordinator I/O. They describe one run on one host. Physical network
failures and agent behavior require separate trials.
