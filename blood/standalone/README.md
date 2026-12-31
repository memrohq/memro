# Experimental one-file offline profile

Build `blood/coordinator` with the pinned toolchain as described in [the Blood guide](../README.md). Copy that one executable to the test machine. No Node, compiler, service installation or cloud account is needed for the following paths.

Use a dedicated private directory and an unprivileged test port. This example uses a temporary profile and a random loopback port.

```sh
export MEMRO_HOME="$(mktemp -d)"
export MEMRO_LOCAL_PORT=0
export MEMRO_PROJECT=example
export MEMRO_WORKSPACE="$PWD"
memro-blood --init
memro-blood --offline
```

Keep the server in the foreground. In your client configuration use the same environment values, including the absolute profile directory. Use `memro-blood --mcp` for newline-delimited JSON-RPC. It offers remember, keyword recall, active work, claim and release with handoff receipts. Without a project, recall returns only global notes. Set the same project ID in clients sharing a scope. There is no embedding model bundled.

For a dedicated Claude workspace, install the native hooks below. Use an absolute workspace root with no trailing slash or path aliases. For Git, set `MEMRO_REPO` to the same repository prefix as the standard hook and work from its root. Without it the hook uses absolute paths. Unsupported inputs, paths outside the root, coordinator failures and competing owners deny the edit. Use one hook implementation per client to avoid duplicate claims.

Initialization refuses an existing profile and writes a verified empty SQLite snapshot in `local-memory.initial.sqlite` before enabling the coordinator. The first later CLI switch to fast mode creates a separate Node-verified backup with its own store receipt. A partial initialization is never resumed automatically. The local clients verify the nonce proof before sending data. They can use the Node coordinator on the same profile. Stop the foreground server before selecting Node with `memro local on` in that environment. Restore the standard Node MCP and hook commands if the binary is unavailable. Never retry an uncertain write automatically.

The cross-platform smoke test runs all three roles with an empty executable search path, checks competing lease owners, project isolation and duplicate startup, then opens both databases with node:sqlite and sqlite3. Run it with `MEMRO_BLOOD_TEST_BINARY` set to the absolute binary path and `node --test blood/standalone/check.mjs`.

## Local messages and sessions

With the coordinator running, set `MEMRO_HOME` and a stable ASCII `MEMRO_SESSION` for each window. Use `memro-blood intent RESOURCE TEXT` to announce work or `memro-blood send SESSION TEXT` to send a message. `inbox` lists current messages. `inbox --read` prints unread messages and records their IDs with the same exclusive receipt lock as Node. A busy lock fails without consuming messages. Messages expire after two hours by default, at 500 entries or on restart. They are visible to other clients holding the local token.

`memro-blood session start` prints a JSON claim. Keep its `lease_id` for `memro-blood session STATE LEASE_ID`. Use `working`, `idle` or `waiting` to refresh the two-hour lease. Use `finished`, `stopped` or `crashed` to end it and release that window’s work in the same durable update. A replaced lease ID cannot close a newer session. The coordinator retains up to 500 terminal records for seven days and excludes resumed records from active history. A process that disappears without reporting an outcome falls back to lease expiry.

## Select an engine or recover offline data

Use an absolute `MEMRO_HOME`. For a new profile use `--init`. To adopt an existing offline SQLite profile, stop its coordinator and run `memro-blood local blood`, then `memro-blood --offline` with `MEMRO_LOCAL_PORT=0`. Exit 3 means a busy lock. Exits 4 and 5 indicate unsafe profile data or a failed verification. Legacy JSON stores and hosted credentials are refused. `local node` selects the Node default and `local off` disables startup. Selection does not launch another runtime or kill any process.

Before accepting writes, the native selector stages a private copy with any recovery logs. It checkpoints only the copy, verifies SQLite integrity and ordered notes, vectors and imports, and retains `native-backup/memory.sqlite` with a separate receipt. The receipt binds both file identities and the snapshot’s SHA-256. Node’s earlier backup and birth-time receipt stay untouched. Node still verifies its own complete receipt when it selects fast mode. Blood checks its own source identity plus the legacy backup’s integrity, inode and row digest when present. Never remove a backup to work around a refusal.

To recover the retained first-use snapshot, create an empty private directory and run `memro-blood recover /absolute/path/to/that-directory`. The command refuses an existing profile. It leaves the source intact. Inspect the recovered notes before choosing that home. Later writes are only in the original store.

To explicitly install Claude Code edit hooks under the selected home, run `memro-blood hooks install /absolute/path/to/memro-blood`. To remove the exact entries use `hooks uninstall` with the same path. Use a stable binary location and launch the client with the same profile, workspace and repository variables. Existing Memro command hooks must be removed first to avoid duplicate claims. The installer preserves other groups and refuses malformed settings.

## Native Claude Code events

The installer registers SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PermissionRequest, Stop and SessionEnd. Keep the configured workspace explicit. Use `memro-blood rule add "Never use obsolete"` to append a workspace rule once. The hook reads bullet points from the workspace’s `.memro/rules.md`, reports them on start and prompt, and warns about simple banned terms. It does not infer new rules from prompt text.

The Git guard warns about potentially destructive shell operations when peers have active work. It uses coordinator claims without invoking Git or running the command. It cannot inspect the actual index, reflogs, aliases, remote tips or other worktrees. Warnings are advisory. File-claim conflicts still deny edits.

Wake is off by default. Set `MEMRO_WAKE_SECONDS` to 1–5 to let the Stop hook wait for an unread message for its own idle generation. A fixed notification asks Claude to check the inbox once per message batch. The hook never executes message text or drives another terminal. A stopped client outside that window receives no background injection. Use `inbox --read` to retrieve and acknowledge mail.

## Lite MCP

Run `memro-blood --mcp --tools=lite` against the running offline coordinator to expose only `remember` and `recall`. The default remains the five-tool profile. Lite recall returns up to three distinct matches by default. Use `limit` from 1 to 50 to request more. A response with `more: true` has further distinct matches. Each hit includes its ID, content and creation time when present. Global hits also include `scope: "global"`. Set `MEMRO_PROJECT` to include that project alongside global notes. Hooks handle coordination separately.

## Read-only local dashboard and explanations

With the standalone listener running, set `MEMRO_PROJECT` to the project to inspect, or unset it for global memories only. Run `memro-blood board --web` and open the printed private link in a browser on the same machine. Anyone with that link on the machine can see the selected notes, global notes and machine-wide live claims. Keep it private. The link expires after 15 minutes, on restart or when evicted by newer links. The listener keeps at most 32 tickets in memory. The browser removes the fragment from the address bar before fetching data.

The page shows up to ten current memories, newest first for an empty query. Searches show the terms the keyword index actually matched and the fraction of distinct query terms found. It never loads external assets. Browser requests carry only the temporary ticket. The listener checks the exact loopback host and port, origin and fetch-site headers. Tickets cannot mint links or call any write endpoint.

- `memro-blood board --why` lists file holders, the machine ID and lease expiration times.
- `memro-blood recall --why checkout` shows scope, matched terms and similarity.
- `memro-blood recall --why --token-budget 100 checkout` also reports omissions from the ten-result shortlist. Ordinary recall is unchanged.

The shared CLI shell is embedded in the binary. After changing `cli/src/dashboard.html`, regenerate the embedded page and its CSP hashes with `node blood/standalone/embed-dashboard.mjs`. Pass a path as the first argument when the shell is in a sibling checkout. This is a maintainer step only.
