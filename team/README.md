# Offline team claims (experimental)

This is the first, foreground-only slice of [#706](https://github.com/memrohq/memro/issues/706#issuecomment-8246154294).
It assumes a trusted host and an untrusted LAN. Everyone uses one project and one
offline coordinator. The existing Node default and standalone Blood engine
continue listening on loopback. A separate prebuilt Memro executable handles
TLS 1.3 with Go's standard library. Users need neither Go nor the other engine.
There is no discovery, automatic enrollment or service installation.

## Boundary for review

* The host explicitly chooses one assigned RFC 1918 IPv4 address and a port.
  No wildcard, public interface, default address or alternate bind. Only the
  claims protocol is available there. The dashboard remains local.
* The host checks its local coordinator's nonce proof and offline mode on the
  same connection it uses for each operation. The local bearer never leaves
  loopback. No redirects, proxy environment or generic HTTP forwarding.
* Both sides use fresh, in-memory device keys. The host approves a specific
  device fingerprint and alias. A private, single-use invitation pins the
  host identity. A short-lived ticket is bound to the enrolled certificate
  and project. Pair again after expiry, revocation or restart.
* A member can acquire and release its own exclusive file or directory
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
   Expect `granted` then `blocked`. Use `active` to see shared claims,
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
after ten minutes, a lost reply, or restart. No persistent keys or retries.
A coordinator outage stops grants. A host restart invalidates all tickets.

Use lowercase ASCII letters, digits, underscores and hyphens for IDs and
aliases, starting with a letter (32 characters max, projects exclude
`agents` and `plans`). Choose one spelling for each path. Use forward
slashes and ASCII letters, numbers, dots, underscores and hyphens within
components. No absolute paths, traversal or `.git`. One host supports 16
devices with 32 live claims each. This does not resolve symlinks or case
aliases. Local hooks on other devices do not participate automatically.

## Development checks

From `team/`, run `go test -race ./...` with `TEAM_NODE` and
`TEAM_BLOOD_BINARY` set to absolute paths to Node 24 and the built Blood
coordinator. CI sets both. Each engine runs in a disposable home with an
empty executable search path and ephemeral loopback listeners. The tests
exercise the actual TLS transport without opening a LAN port. The production
address and subnet policies are tested separately. Use
`go build -trimpath -o memro-team .` for a local development build.
