# Ten-agent acceptance map

[Issue #797](https://github.com/memrohq/memro/issues/797) asks whether a team
can deliver one feature across machines and recover interruptions. Start with
the smaller checks below. A pass in one row does not imply an end-to-end pass.

| Question | Existing evidence in this checkout | What still needs a separate trial |
| --- | --- | --- |
| Can two members own overlapping paths? | [TLS claim waves](../../team/concurrency_test.go) race siblings, then identical or nested paths. They revoke the winner and try a late release. | Actual LAN links, a partition during renewal, and final worktree diffs on each machine |
| Does pairing survive a failed save? | [Checkpoint failures](../../team/board_integration_test.go) distinguish pre-write failure from an uncertain commit. [Join retry](../../team/join_test.go) reuses the same identity. [Host crash](../../team/board_lock_test.go) kills the host after the pairing checkpoint and before the reply. The client needs a new invitation. | Repeat across physical devices with a network interruption during pairing |
| Can the team finish login? | [Ticket flow](../../team/board_integration_test.go) tests device ownership, prerequisites, correction and independent approval. [Board reload](../../team/board_test.go) checks project isolation. [Writer recovery](../../team/board_lock_test.go) kills the writer after assignment and checks the restored revision and history. | Execute the resulting login journey. An approved `test-*` reference alone cannot prove that the form, password check and session work together. |
| Is acknowledged local work durable? | [Coordinator durability](../../cli/test/local-durability.test.js) kills the coordinator just after acknowledgements. [Offline handoff](../../cli/test/offline-handoff.test.js) checks receipts and restart. | Recover a killed editor's uncommitted work and prove the next editor cannot overwrite it silently. |
| Does an assignment reach the right person? | [Pickup](../../cli/test/task-pickup.test.js) checks competing workers and changed dependencies. [Cloud handoffs](../../server/internal/api/task_handoff_integration_test.go) exercise transitions and inbox writes against PostgreSQL. | Check delivery and acknowledgement at the actual editor after disconnection or context exhaustion. An inbox insert proves neither. |
| Can a decision be trusted? | [Project scope](../../cli/test/offline-project.test.js), [context selection](../../cli/test/memory-context.test.js), [duplicate groups](../../cli/test/memory-cleanup.test.js) and [stale flags](../../blood/staleness/README.md) cover different stages. File edits alone do not invalidate a note. | Label current, superseded and competing facts across projects. Verify author, source, explanation and cold and warm recall latency for each tool. |
| Do warnings help without interrupting safe edits? | [Shared journeys](../../cli/test/contract-check.test.js), [caller warnings](../../cli/test/blood-conflicts.test.js) and [semantic fixtures](semantic.mjs) cover separate risks. | Score labeled safe and conflicting edits against the same workload, including renames, deletions, manifests and cross-language interfaces. |
| Can a new developer see who is waiting? | [Adapter matrix](../../cli/test/conformance-matrix.test.js) and [guided tour](../../blood/onboarding/README.md) exercise scripted paths. | Time a fresh installation, first approval, first recall and handoff in each real editor. |

## Replay the single-host team checks

Use Node 24, Go with race detector support, and a release build of
`blood/coordinator` from the same commit. See [team setup](../../team/README.md).
From the checkout root, use a fresh output directory and an absolute binary path.
These tests use disposable profiles and loopback TLS. They do not launch coding
agents or ask for an account.

```sh
set -eu
export TEAM_NODE="$(node -p process.execPath)"
export TEAM_BLOOD_BINARY=/absolute/path/to/memro-blood
test -x "$TEAM_BLOOD_BINARY"
out="$(mktemp -d)"
echo "$out"
{ git rev-parse HEAD; git status --short; node --version; go version; go env GOOS GOARCH; } > "$out/environment.txt"
(cd team && GOWORK=off go test -race -count=1 -json .) > "$out/team.jsonl"
python3 bench/coordination/check_team.py < "$out/team.jsonl" > "$out/claims.json"
python3 -B bench/coordination/test_check_team.py
```

Keep the Go exit status and raw stream. Go can succeed with a missing runtime
because its tests skip. The checker rejects skips, failures, incomplete runs,
missing waves and inconsistent counts. It checks this specific fixture. It
cannot authenticate the binaries or verify that two clients are on different
machines. Record the Blood compiler version and any local edits with the run.

One replay at `18283513ed94df2c0d3a478b22b3d3ccffd6c548` on macOS arm64,
Go 1.27.5, Node 24.24.0 and Blood 0.0.28 produced these raw counts. Each engine
ran one wave per size. No tests skipped or timed out.

| Engine | Devices | Independent grants | Winners on overlap | Blocked contenders | Late releases accepted after revocation |
| --- | ---: | ---: | ---: | ---: | ---: |
| Node | 5 | 5/5 | 1/5 | 4/4 | 0/1 |
| Node | 10 | 10/10 | 1/10 | 9/9 | 0/1 |
| Node | 16 | 16/16 | 1/16 | 15/15 | 0/1 |
| Blood | 5 | 5/5 | 1/5 | 4/4 | 0/1 |
| Blood | 10 | 10/10 | 1/10 | 9/9 | 0/1 |
| Blood | 16 | 16/16 | 1/16 | 15/15 | 0/1 |

## What counts toward the full scenario

Freeze the base commit, expected files and contents, ten roles, dependencies,
fault points, seeds and deadlines before either arm. Keep separate results for
plain worktrees and coordinated worktrees by host, engine and editor. Preserve
each action's project, session, ticket revision, owner, resource, rule, lease
expiry and outcome. Distinguish an advisory warning from a denied operation.
Keep secrets and raw prompts out of the report.

Require an independent test that the same synthetic user can sign in, an
incorrect password fails and the returned session belongs to that user.
Compare the actual worktree diffs with the expected edits, including work
left by the interrupted editor. Report all misses, timeouts and exclusions.
A missing denominator is unmeasured. The table above supplies no comparative
agent score, LAN recovery rate, or pass on the separate worktrees v3 criteria.
