# Offline quality checks

Run from the repository root on Node 24 or newer with `node:sqlite` enabled.

```sh
node cli/bench/quality/recall.mjs
node cli/bench/quality/run.mjs --history
node cli/bench/quality/run.mjs --rounds 100 --strict
```

The first command checks ranking in memory. The runner adds an installation, hook timings, competing edits and a crash and restore drill. It prints JSON. It uses disposable homes, a loopback coordinator on an ephemeral port and synthetic notes. The worktree, account and installed user profile stay unchanged. The ordinary CLI test suite includes a one-round correctness check wherever SQLite is available.

## Reading the results

- `coding` uses eight hand-written file decisions and two query forms each. It checks the expected ID and excludes replaced notes and other projects. These are development examples.
- `--history` requires Git and a full checkout. It ranks first-parent PR merge and squash messages against the repository's 30 existing GitHub questions. Only the PR numbers label relevant messages. Missing evidence is counted separately. The Git messages omit issue discussions and review threads. This measures retrieval of a PR, not the accuracy of an answer.
- `keyword` times the first ranking call and varying warm queries on 25,000 synthetic notes. `oneNoteHttp` includes HTTP and JSON on a small store. Neither includes a model.
- `firstRecallMs` runs offline Codex setup from source, starts the installed coordinator, saves through the configured MCP launcher and reads the same ID and content in another process. It excludes package download, user decisions and host approval.
- `hooks` separates elapsed process time through output closure from the handler duration recorded in the hook log. The prompt and simulated shell tool events use a running coordinator. The shell command is input data and never runs. A missing completion fails the drill even when the process returns zero.
- `contention` races ten logical sessions for one resource on one machine. Exactly one must win. A competing Codex patch must be denied after restart, then allowed after an acknowledged transfer of ownership.
- `recovery` kills the child coordinator after a confirmed write, checks both saved IDs and replays the keyed save. It repeats the memory checks on a separate installation using only the verified SQLite snapshot made by the migration backup routine. The lease check covers restart of the original profile. The memory snapshot contains no coordinator leases.

All percentiles use nearest rank. A correctness failure exits nonzero. `--strict` also requires at least 20 rounds and enforces the elapsed-time targets printed in `checks`. History retrieval is diagnostic. A short local run cannot establish production uptime, real onboarding rates, cross-machine behavior or a 24-hour soak. Track those independently before changing a release rating.
