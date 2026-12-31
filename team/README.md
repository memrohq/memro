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
  A lost reply means stop and check. Never replay queued operations.
* The [bounded team model](../blood/model/team.md) explores conflicting
  grants, revocation, replay, partitions and crash boundaries. Longer-lived
  membership, automatic hook routing, persistent invitation recovery and
  cross-network sync are outside this first version.
