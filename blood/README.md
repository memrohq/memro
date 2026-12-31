# Experimental Blood coordinator

Pre-alpha opt-in for [#654](https://github.com/memrohq/memro/issues/654). Node remains the default. Use a private test home. Run the Node CLI switch only when it is available. Do not start this executable against a live profile by hand.

## Build and verify

Use [Blood 0.0.28](https://github.com/anomalyco/blood/releases/tag/v0.0.28), Node 24 and the official SQLite CLI. From the repository root, on macOS or Linux, run

```sh
for pkg in model coordinator; do
  (cd "blood/$pkg" && blood pkg fetch && blood --frozen check && blood --frozen test --show-output) || exit 1
done
out=$(mktemp -d)
(cd blood/coordinator && blood --frozen build --release -o "$out/memro-blood")
node blood/fault-build.mjs "$out/fault-blood"
node blood/interop.mjs "$out/memro-blood" "$out/fault-blood"
```

Windows uses the same commands with .exe output names. The workflow tests macOS arm64, Linux x86_64 and arm64, and Windows x86_64. Its results are advisory while Blood is pre-alpha. The fault build instruments a temporary copy for tests. Never install it.

## Scope

* The finite model explores one path, two agents, lease expiry, renewal, release, handoff, restart and crash. Each acknowledged mutation checkpoints first. Four laws run with crashes enabled and disabled. This checks the abstract protocol. It does not prove the server implementation.
* The HTTP server listens on IPv4 loopback. It authenticates requests with the local bearer token and returns the hook's nonce proof. Coordination snapshots use the Node state format and stable atomic replacement. The installed hook uses a claim probe for its pre-action check. Cloud sync, remote control, agent history and merge prediction are outside this experiment.
* Memory uses the existing SQLite schema and bound inserts through [bsqlite](https://github.com/anomalyco/blood/blob/v0.0.28/pkg/bsqlite/README.md#file-access-and-limits). Coordination settings and HTTP still use JSON. There is no separate notes file. A prepared SQLite backup must pass integrity and schema checks. Both engines must hold an exclusive transaction on the companion local-writer.sqlite for their lifetime. Only use a CLI version that supports that lock.
* Keyword search uses a small in-memory term index. It advertises `search_mode: keyword` and `local_embeddings: false`. Existing vectors are preserved. For semantic recall, keep Node enabled. The index does not implement Node's complete ranking, time filters or typo matching.
* Interop tests use disposable Node stores, check original raw note and vector bytes, and compare SQLite CLI and node:sqlite after commits and interrupted transactions in DELETE and WAL modes. POSIX supports a live WAL index. Windows requires exclusive writer access and can refuse a live shared index. Never detach a database from its WAL after a crash.
