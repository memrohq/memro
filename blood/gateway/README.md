# Experimental personal note gateway

Exchange selected text between your own devices over a private network.
Each project has a separate append-only journal. All paired devices can
read **the entire shared history**, including previous and deleted versions.
For offline claims use [Memro Team](../../team/README.md).

This preview does not connect to either coordinator, scan or change the
Memro SQLite store, index notes, or start with Memro. It has no discovery,
cloud account, or automatic replication. Pending edits and read cursors
remain your responsibility. See the [sync model](../model/sync.md).

## Build and check

From this directory with Go 1.26 or later:

```sh
export GOWORK=off
go build -o gateway .
go test -race ./...
```

The tests use a fake credential store and ephemeral loopback listeners.
This source preview has no installer or published binary. Host it on a
system with POSIX permissions. Use a dedicated private directory on a
trusted filesystem. The journal is plaintext. Protect local backups too.

## Pair your devices

1. Run `./gateway id` on each device. Exchange the public certificates
   and compare SHA-256 fingerprints on both screens. Private keys stay in
   the OS credential store. Failure to access it stops pairing.
2. On the host, set `MEMRO_GATEWAY_DIR` to an absolute private directory
   (mode 0700). For example, in an interactive terminal run
   `MEMRO_GATEWAY_DIR="$HOME/personal-journal" ./gateway enable INTERFACE PRIVATE_IP:PORT PROJECT --share-notes`.
   Choose a named interface, an assigned private IP and an unprivileged
   port. Bracket IPv6 addresses. The listener requires explicit consent.
3. In the host console enter `invite DEVICE_CERT`, then confirm the
   device fingerprint and privately transfer the single-use code.
4. On the device run `./gateway pair PRIVATE_IP:PORT PROJECT HOST_CERT`.
   Confirm the host fingerprint and enter the code. Invitations expire
   after ten minutes or five attempts. Pair each device separately.
5. Use `revoke FINGERPRINT` in the host console to remove a device.
   Revocation cannot recall earlier copies. Use `disable` to stop.
   EOF, interrupt and interface loss also shut the listener. After a
   restart, pair again to access the retained journal.

## Renew an expired identity

The device certificate lasts one year. Check the system clock first.
If the certificate has expired, stop any gateway host on that device,
run `./gateway renew` in a terminal and type `renew` to confirm. This
replaces the key and certificate and changes the fingerprint. A valid,
future-dated, damaged or inaccessible identity cannot be renewed.

Repeat the pairing steps above for each affected connection. Run
`./gateway id`, compare the new fingerprint, restart the host if needed,
and use a fresh invitation with `./gateway pair`. The journal is unchanged.

First use and renewal share an exclusive per-user lock in
`~/.memro-gateway-identity.lock`. This file contains no credentials.
Leave it in place so concurrent commands use the same lock.

## Exchange a note

Run `./gateway share PRIVATE_IP:PORT PROJECT` in a paired terminal.
Enter one change, review the note and destination, then type `share`.

```json
{"Action":"edit","Operation":"edit1","Note":"decision","Base":0,"Text":"Use the staging fixture"}
```

For long edits, save one JSON object in a regular file and run
`./gateway share PRIVATE_IP:PORT PROJECT --file edit.json`. The file
can contain up to 64 KiB including whitespace. Note text is limited to
10,000 UTF-8 bytes. Keep stdin and stderr connected to the terminal.
Review the full change and destination there, then type `share` to send.
The file supplies only the change. Protect or remove it after use.

Project, operation and note IDs allow 1–64 ASCII letters, digits,
underscores or hyphens. Use a fresh operation ID per device and change.
Retry the identical operation after a lost response. Use the note's last
observed revision as its next base, or zero for a new note. A `delete`
has no text. Concurrent edits remain visible as siblings. A late edit
cannot clear a tombstone.

Run `./gateway changes PRIVATE_IP:PORT PROJECT 0` to read up to 64 changes.
After saving the page, replace zero with the last saved revision.
Continue until `Complete` is true.
