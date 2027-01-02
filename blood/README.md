# Experimental Blood coordinator

Pre-alpha opt-in for [#654](https://github.com/memrohq/memro/issues/654). Offline keyword profiles prefer an installed, verified Blood build that supports context selection. Use a private test home. The CLI manages the coordinator and backup. Do not start it by hand against a live profile.

## Install on Linux or Apple silicon

The [coordinator prerelease](https://github.com/memrohq/memro/releases/tag/memro-blood-v0.1.0) supports glibc Linux on x86-64 and ARM64, and macOS on ARM64. The shell installer needs curl and either sha256sum or shasum. It reads no account credentials, installs only the reviewed executable and leaves running coordinators alone.

```sh
curl -fsSL --proto '=https' https://raw.githubusercontent.com/memrohq/memro/main/blood/release/install.sh -o install-memro-blood.sh
sh install-memro-blood.sh
```

With an existing offline Node profile, wait until agents are idle and run `npx memro-cli@latest local on --fast`. That command also works without the shell installer. It can download the pinned build itself.

For a **standalone coordinator without Node**, start a separate profile. The released binary accepts `--init` only when the profile has no existing `.memro` directory. Use the same profile for subsequent starts. This example runs in the foreground and chooses a free port.

```sh
(
bin="${MEMRO_HOME:-$HOME}/.memro/bin/memro-blood"
export MEMRO_HOME="$HOME/.local/share/memro-standalone" MEMRO_LOCAL_PORT=0
mkdir -p "$MEMRO_HOME"
if [ ! -e "$MEMRO_HOME/.memro" ]; then "$bin" --init || exit 1; fi
"$bin" --offline
)
```

Stop with Ctrl+C. The v0.1.0 binary provides the coordinator, `--mcp` and `--hook`. It lacks the context selector and board found in newer source builds. Automatic selection therefore keeps Node with v0.1.0. Use the explicit fast command only if you accept those limits. The Homebrew formula for Dock installs a separate product.

## Safe offline retries

When `/health` advertises `save_ids: true`, local `POST /memory` and MCP `remember`
accept an optional `save_id`. Generate a lowercase UUID once per logical save.
If a reply is lost or the write is uncertain, restart the coordinator if needed
and retry with that UUID, content, project and memory type. A replay returns the
original note ID and `replayed: true`, preserving the first writer's attribution.
Changing the note under the same UUID returns HTTP 409. Omitting the UUID keeps
the existing behavior of saving a new note. The key lives in the same SQLite
record, so a crash cannot commit the note separately from its retry key.

## When storage is busy

One worker runs storage requests in order. Up to 32 more requests can wait,
with a 4 MiB limit on queued request bytes. The eight-second budget starts at
admission. Health checks stay available while storage is blocked.

* HTTP 503 `queue_full` with `accepted: false` and `Retry-After: 1` means the
  request never started. This includes requests that expired while waiting.
* HTTP 503 `outcome_unknown` means the operation may still commit. Check the
  result using the supplied `save_id`, `claim_id` or `lease_id` when present.
  A lost reply is also uncertain. Never replay an unkeyed write blindly.

## Build and verify

Use [Blood 0.0.28](https://github.com/anomalyco/blood/releases/tag/v0.0.28), Node 24 and the official SQLite CLI. From the repository root, on macOS or Linux, run

```sh
for pkg in model coordinator; do
  (cd "blood/$pkg" && blood pkg fetch && blood --frozen check && blood --frozen test --show-output) || exit 1
done
out=$(mktemp -d)
(cd blood/coordinator && blood --frozen build --release -o "$out/memro-blood")
export MEMRO_BLOOD_TEST_BINARY="$out/memro-blood"
export MEMRO_BLOOD_FAULT_BINARY="$out/fault-blood"
(cd blood/interop && blood pkg fetch && blood --frozen check &&
  blood --frozen run -- "$MEMRO_BLOOD_FAULT_BINARY" &&
  blood --frozen test --engine native --show-output)
node --test cli/test/local-durability.test.js cli/test/local-fast.test.js blood/interop/storage-queue.mjs
```

Windows uses the same commands with .exe output names. The workflow tests macOS arm64, Linux x86_64 and arm64, and Windows x86_64. Its results are advisory while Blood is pre-alpha. The fault build instruments a temporary copy for tests. Never install it.

The native tests in `blood/interop` generate note sets, vector bytes, claim sequences and crash order from seed 659. Each trial visits every crash boundary (before INSERT, before COMMIT and after COMMIT before acknowledgement) in both DELETE and WAL modes. The test starts real Node and Blood coordinators on ephemeral loopback ports, checks both lock directions, and reopens each store after SIGKILL. The Node adapter is limited to invoking the production JS APIs and reading rows through `node:sqlite`. Blood compares those rows with the official SQLite CLI and opens the notes read-only through bsqlite. To repeat a failure, put the printed token in the `replay` option of `verify.property` and rerun the native test.

## Offline network boundary

The Blood binary needs local HTTP for the coordinator, MCP and the edit hook. Only [loopback.blood](coordinator/loopback.blood) holds the raw network effect. Startup can ask `Listener` to serve on IPv4 loopback. Standalone requests go through `LocalClient`, which fixes the host to `127.0.0.1` and accepts a numeric port and a slash-prefixed path. The pinned HTTP stream uses literal lookup and rejects responses other than 200 without following redirects. Handlers have neither service.

After fetching the coordinator dependencies, run `node blood/standalone/offline-effects.mjs`. CI compiles a control and five temporary variants that must each fail specifically for missing network authority. It never runs those variants. Any change to the transport, package grants or lockfile requires reviewing the listener, request destination and HTTP behavior before updating the SHA-256 digests in the check. The guarantee covers the Blood application with that reviewed transport and dependencies. It does not cover the Node fallback, package downloads or the host OS.

## Experimental CLI switch

Connect offline first and keep agents idle while switching. On first use, `memro local on --fast` downloads the pinned GitHub release asset for this platform into the private profile's `bin` folder. It sends no account credentials. To provision an air-gapped machine, put the exact pinned asset there as `memro-blood` (Windows `memro-blood.exe`) and grant owner execute permission. A missing release, failed verification or incompatible platform leaves Node available. An existing mismatched executable must be moved aside before retrying. See [release verification](release/README.md).

* `memro local on --fast` verifies the binary, stops the authenticated coordinator, takes the writer lock and creates a standalone SQLite backup including committed WAL data. It checks integrity and compares hashes of all note, vector and import rows. The original backup remains in `local-memory.before-blood.sqlite`. The CLI starts Blood and checks its token proof.
* `memro local on` prefers a compatible, verified, installed Blood binary for offline keyword search. New offline connections make the same choice when no coordinator is running. Neither path downloads Blood. Missing or invalid builds, cloud accounts and semantic search keep Node.
* `memro local on --node` selects Node again. `memro local off` stops fast mode and disables local coordination. Both leave notes in the same database. No transfer is needed.
* If the executable goes missing, the installed launcher can fall back to Node under the same lock. An explicit unsupported opt-in fails before stopping Node. Stay on Node for semantic search or cloud coordination.

## Budgeted recall

Set `token_budget` on local MCP recall or `GET /search` to an integer from 16 through 1,000,000. Both engines use the existing Memro estimate of four UTF-8 bytes per token, including JSON, attribution, separators and escaping. This is an estimate, so allow headroom for the target model. Omit it for the original response.

Within the ranked shortlist, skip superseded notes and copies differing only by line endings or trailing whitespace on a line. Preserve case, wording, indentation and attribution. If the full set is too large, keep whole notes in rank order, skip oversized rows and include `budget_exceeded: true`. No note is truncated.

## Scope

* The finite model explores one path, two agents, lease expiry, renewal, release, handoff, restart and crash. Each acknowledged mutation checkpoints first. Four laws run with crashes enabled and disabled. This checks the abstract protocol. It does not prove the server implementation.
* The HTTP server listens on IPv4 loopback. It authenticates requests with the local bearer token and returns the hook's nonce proof. Coordination snapshots use the Node state format and stable atomic replacement. The installed hook uses a claim probe for its pre-action check. Cloud sync, remote control, agent history and merge prediction are outside this experiment.
* Memory uses the existing SQLite schema and bound inserts through [bsqlite](https://github.com/anomalyco/blood/blob/v0.0.28/pkg/bsqlite/README.md#file-access-and-limits). Coordination settings and HTTP still use JSON. There is no separate notes file. A prepared SQLite backup must pass integrity and schema checks. Both engines reserve the sole writer slot on the companion `local-writer.sqlite` for their lifetime. Node uses `BEGIN IMMEDIATE` and Blood uses `BEGIN EXCLUSIVE`. Only use a CLI version that supports that lock.
* GET /search stays keyword-only. Set `MEMRO_BLOOD_SEMANTIC=1` in a persistent local MCP process to opt in to hybrid recall with an already-installed on-device BGE small English model. The authenticated coordinator must advertise `query_vectors`. The query-only Node worker starts lazily, checks the local assets and stays warm. It has no provider selection or store handle. A missing model, unsupported profile, or five-second timeout returns keyword search with an explicit mode. The helper never downloads assets.
* Blood reads ready 384-dimensional unit vectors for the exact model revision from the shared SQLite file. It fuses cosine and BM25 scores with the same floor as Node. Unindexed rows still qualify by keyword. New writes need Node indexing before they gain vectors. The hybrid path rebuilds the term index and scans the stored vectors per query. The tests use synthetic vectors and compare ranked IDs with Node. Full Node typo correction, multilingual tokenization and historical question interpretation are still missing. Native inference remains a separate dependency for standalone semantic search.
* Interop tests use disposable Node stores, check original raw note and vector bytes, and compare SQLite CLI and node:sqlite after commits and interrupted transactions in DELETE and WAL modes. POSIX supports a live WAL index. Windows requires exclusive writer access and can refuse a live shared index. Never detach a database from its WAL after a crash.

## Experimental local secret scan

To opt in, create an empty file named `scan-secrets` in the local profile directory alongside `local.json`. Delete that marker to turn it off. Both coordinators check the marker on each new local memory save. A likely secret in the content, project, author or memory type returns HTTP 400 before storage or indexing, without echoing the match. Existing notes are unchanged.

The scanner recognizes common key prefixes, bearer tokens, credential assignments and private key headers. It can flag examples and miss unfamiliar or encoded credentials. It covers local memory saves only. It does not scan old notes, imports, cloud requests or handoffs.
