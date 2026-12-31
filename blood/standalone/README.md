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

Keep the server in the foreground. In your client configuration use the same environment values, including the absolute profile directory. Use `memro-blood --mcp` for newline-delimited JSON-RPC. It offers remember, keyword recall, active work, claim and release with handoff receipts. Specify a project ID for recall, either in the environment or in the request. Set the same project ID in all clients sharing a scope. There is no embedding model bundled.

For a dedicated Claude workspace, configure `memro-blood --hook` only for PreToolUse Edit, Write and MultiEdit. Use an absolute workspace root with no trailing slash or path aliases. For Git, set `MEMRO_REPO` to the same repository prefix as the standard hook and work from its root. Without it the hook uses absolute paths. Unsupported inputs, paths outside the root, coordinator failures and competing owners deny the edit. Only file leases are covered. Git protections, rules, notifications, command hooks and automatic project discovery still require the standard Node client. Keep those hooks enabled.

Initialization refuses an existing profile and writes a verified empty SQLite snapshot in `local-memory.initial.sqlite` before enabling the coordinator. The first later CLI switch to fast mode creates a separate Node-verified backup with its own store receipt. A partial initialization is never resumed automatically. The local clients verify the nonce proof before sending data. They can use the Node coordinator on the same profile. Stop the foreground server before selecting Node with `memro local on` in that environment. Restore the standard Node MCP and hook commands if the binary is unavailable. Never retry an uncertain write automatically.

The cross-platform smoke test runs all three roles with an empty executable search path, checks competing lease owners, project isolation and duplicate startup, then opens both databases with node:sqlite and sqlite3. Run it with `MEMRO_BLOOD_TEST_BINARY` set to the absolute binary path and `node --test blood/standalone/check.mjs`.

## Local messages and sessions

With the coordinator running, set `MEMRO_HOME` and a stable ASCII `MEMRO_SESSION` for each window. Use `memro-blood intent RESOURCE TEXT` to announce work or `memro-blood send SESSION TEXT` to send a message. `inbox` lists current messages. `inbox --read` prints unread messages and records their IDs with the same exclusive receipt lock as Node. A busy lock fails without consuming messages. Messages expire after two hours by default, at 500 entries or on restart. They are visible to other clients holding the local token.

`memro-blood session start` prints a JSON claim. Keep its `lease_id` for `memro-blood session STATE LEASE_ID`. Use `working`, `idle` or `waiting` to refresh the two-hour lease. Use `finished`, `stopped` or `crashed` to end it and release that window’s work in the same durable update. A replaced lease ID cannot close a newer session. The coordinator retains up to 500 terminal records for seven days and excludes resumed records from active history. A process that disappears without reporting an outcome falls back to lease expiry.
