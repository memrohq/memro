# Changelog

All notable changes to Memro will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and every release and package raises only the last number of its version (see RELEASING.md).

## [Unreleased]

### `memro-cli` 0.1.25 and related changes

Published to npm on 2027-01-02 from [`a784183b55`](https://github.com/memrohq/memro/commit/a784183b55a0131319a1cbd17fb2843102e7a496).

- **Offline mode requires Node.js 22.13 or newer** with built-in `node:sqlite`. SQLite is now the only offline memory store. Account mode still supports Node.js 18 and newer. [#865](https://github.com/memrohq/memro/pull/865)
- The Blood coordinator limits queued storage work and distinguishes a request that never started from a write whose outcome is unknown. [#864](https://github.com/memrohq/memro/pull/864)
- The offline dashboard shows who holds each file. Opening it no longer triggers cleanup. [#872](https://github.com/memrohq/memro/pull/872)
- Recall explanations show the evidence behind a match. Rule warnings identify the source line, and the board shows active file owners. [#875](https://github.com/memrohq/memro/pull/875)
- A stale visit to another checkout no longer blocks its owner's Git writes after the visiting agent moves on. Live file claims still apply. [#876](https://github.com/memrohq/memro/pull/876)
- Phone coordination, activity and replies use the selected team. [#871](https://github.com/memrohq/memro/pull/871)
- When you opt in to sharing agent activity, agent details retain full replies for 24 hours. Hooks redact common credentials, and the board keeps a short summary. [#873](https://github.com/memrohq/memro/pull/873)
- The assigning agent gets an inbox message when a worker starts a requested correction and another when a person approves the result. [#878](https://github.com/memrohq/memro/pull/878)

## [v0.1.16] - 2027-01-01

This release includes `memro-cli` 0.1.24.

### Offline memory and coordination

- Offline claims, releases and handoffs are saved to disk before confirmation. A crash immediately after a successful reply no longer loses a claim or handoff or brings back a released claim. [#650](https://github.com/memrohq/memro/pull/650)
- Handoffs stay in delivery order until receipt or recorded expiry. A delayed handoff cannot release a replacement lease. [#671](https://github.com/memrohq/memro/pull/671) [#675](https://github.com/memrohq/memro/pull/675)
- Repositories without an origin keep separate memories, while linked worktrees share their project's history. Older Node versions report when they cannot open an existing SQLite history. [#629](https://github.com/memrohq/memro/pull/629) [#648](https://github.com/memrohq/memro/pull/648) [#647](https://github.com/memrohq/memro/pull/647)
- Offline recall uses nearby subject terms and speaker context, fits complete results within the MCP token budget and can show decisions as of a UTC date. The lighter MCP profile reduces session overhead. [#607](https://github.com/memrohq/memro/pull/607) [#614](https://github.com/memrohq/memro/pull/614) [#638](https://github.com/memrohq/memro/pull/638) [#678](https://github.com/memrohq/memro/pull/678)
- `memro conflicts` shows overlapping work. Edit hooks make fewer Git calls and can suggest a shared check when agents change different parts of the same workflow. [#622](https://github.com/memrohq/memro/pull/622) [#631](https://github.com/memrohq/memro/pull/631) [#655](https://github.com/memrohq/memro/pull/655)

### Experimental Blood tools

- Opt in with `memro local on --fast`. The CLI verifies the coordinator binary. On the first switch to fast mode, it backs up the shared SQLite store. Later switches reuse that original snapshot. Node remains the default. Run `memro local on` to switch back. [#663](https://github.com/memrohq/memro/pull/663) [#676](https://github.com/memrohq/memro/pull/676) [#709](https://github.com/memrohq/memro/pull/709)
- Experimental tools include a standalone offline binary, native status and recall commands, a faster edit hook with Node fallback and local vector ranking. The Blood coordinator and standalone client restrict networking to loopback. [#690](https://github.com/memrohq/memro/pull/690) [#680](https://github.com/memrohq/memro/pull/680) [#682](https://github.com/memrohq/memro/pull/682) [#686](https://github.com/memrohq/memro/pull/686) [#715](https://github.com/memrohq/memro/pull/715)
- Optional checks flag likely credentials before local saves and check staged files against ownership and project rules. The memory receipt tool can verify a complete offline JSON export against a separately saved final receipt before import. [#677](https://github.com/memrohq/memro/pull/677) [#685](https://github.com/memrohq/memro/pull/685) [#687](https://github.com/memrohq/memro/pull/687) [#717](https://github.com/memrohq/memro/pull/717)

### Teams and agents

- Cloud lease renewals now serialize with competing claims and recheck expiry after waiting for a lock. [#664](https://github.com/memrohq/memro/pull/664)
- Named tasks are checked again after loading working memory. Automatic pool pickup checks readiness under the assignment lock, so a reassigned or newly blocked task is not delivered to the wrong worker. [#672](https://github.com/memrohq/memro/pull/672) [#673](https://github.com/memrohq/memro/pull/673)
- The terminal board adds a live Tasks tab and confirmed completion. Members can preview memories before sharing them with a team and share skills across Hermes, Claude Code and Codex. [#640](https://github.com/memrohq/memro/pull/640) [#611](https://github.com/memrohq/memro/pull/611) [#421](https://github.com/memrohq/memro/pull/421)

### Security and reliability

- Project keys stay outside the checkout by default. A lost import response can be retried using the original offline memory IDs. [#477](https://github.com/memrohq/memro/pull/477) [#610](https://github.com/memrohq/memro/pull/610)
- The CLI, hooks, plugin and memrod only send a saved key to its own server. Offline imports skip acknowledged batches on retry, and piped tests with an uncertain exit status show an unknown result ([#454](https://github.com/memrohq/memro/issues/454)).

## [v0.1.15] - 2026-12-30

This release includes `memro-cli` 0.1.23.

### `memro-cli` 0.1.23

- Search offline memories by meaning without Docker after a one-time model download. [#579](https://github.com/memrohq/memro/pull/579)
- `memro release <file>` now frees a held file offline too. [#605](https://github.com/memrohq/memro/pull/605)
- The CLI waits for confirmation before reporting that an offline memory was saved. [#593](https://github.com/memrohq/memro/pull/593)
- `memro connect` guides you through setup. With a Memro account, `--tools lite|developer|full` chooses which tools agents see; offline setup is unaffected. [#578](https://github.com/memrohq/memro/pull/578)

## [v0.1.14] - 2026-12-27

This release includes `memro-cli` 0.1.21, `memro` (Python) 0.2.5, `memro-mcp` 0.2.6 and `@memro/sdk` 0.2.3.

### Offline memory you can rely on

- **Agents remember and recall with no account** (`memro-cli`): `connect --offline` adds a local MCP server (`remember`, `recall`, `get_active_work`, `claim_task`, `release_task`) to ten tools, so agents save what matters exactly as they do online. [#488](https://github.com/memrohq/memro/pull/488)
- **Offline memories are never lost** (`memro-cli`): a save is confirmed only once it is on disk, the 5,000 limit that deleted the oldest memories is gone, and an unreadable memory file is kept aside instead of overwritten. [#483](https://github.com/memrohq/memro/pull/483)
- **Offline machines no longer contact Memro Cloud from `memro status` and `memro rules`** (`memro-cli`): `rules` sent the project's name or folder path, and `status` reported a key that doesn't exist as "not valid". `status` now says the machine is offline and lists the tools set up. With an account, a server outage is no longer reported as an invalid key.
- **Better search for offline memory** (`memro-cli`): `recall` and the hooks now rank by how telling each word is, match word forms (deploy, deployed) and parts of code names (`cartTotal`), and search text in any script; Chinese, Japanese, Hindi or Russian memories could be saved but never found. 

### Security

- **A review of the whole codebase**, with its medium and low findings fixed: repository and peer input in the CLI, memrod approvals and task verification (sandboxed tests), the console (no ad tag, a Content-Security-Policy, typed device codes), the server's authorisation, limits, connectors and data integrity (migration 0084), the SDKs, the release workflow (least-privilege jobs, pinned actions, signed provenance for memrod binaries), the MCP server and the plugins. [#464](https://github.com/memrohq/memro/pull/464) [#467](https://github.com/memrohq/memro/pull/467) [#468](https://github.com/memrohq/memro/pull/468) [#471](https://github.com/memrohq/memro/pull/471) [#472](https://github.com/memrohq/memro/pull/472) [#474](https://github.com/memrohq/memro/pull/474) [#487](https://github.com/memrohq/memro/pull/487)
- **Behaviour changes**: with no `METRICS_TOKEN`, `/metrics` answers only the server's own machine; a message signed `user` counts as the person's prompt only when the server says so; Linux dispatchers need `bubblewrap` for automatic verification; JavaScript's `agent.toJSON()` no longer includes the private key (use `agent.identity()`); the dashboard container listens on 8080.

### Also in this release

- **Delete your account**: `DELETE /account`, and a button on the dashboard's Account page, delete your account with its memories, files, keys, sessions and phones. Staff deleting an account now also clears its registered phones and personal coordination data, which used to stay. Distributions can refuse a deletion with `app.WithAccountGuard`, e.g. while a subscription is active.
- **`memro` says when an update is out** (`memro-cli`): once a day, quick commands such as `status`, `doctor` and `agents` check npm and end with "Memro x.y.z is available … Update: npx memro-cli@latest doctor". Never offline, in CI or in scripts; `MEMRO_NO_UPDATE_CHECK=1` turns it off.
- **Request timeouts cover the whole response** (`@memro/sdk`): a response that stalled after its headers waited forever.
- **Push without a key file**: on a Google Cloud VM, `FCM_PROJECT_ID` sends as the VM's own service account; iOS notifications for "Approve: …" waits carry Approve and Deny buttons. [#475](https://github.com/memrohq/memro/pull/475)
- **Team keys explained** (`memro-cli`): `status` and `doctor` show whether a key is personal or for a team, and `connect` offers the team when the account joins one later. [#486](https://github.com/memrohq/memro/pull/486)
- **Zed** in `memro connect`. [#479](https://github.com/memrohq/memro/pull/479)
- **A README that gives memory and coordination equal weight.** [#466](https://github.com/memrohq/memro/pull/466)
- **Steadier CLI tests**, and test runs no longer leave coordinators running. [#484](https://github.com/memrohq/memro/pull/484) [#485](https://github.com/memrohq/memro/pull/485)

## [v0.1.13] - 2026-12-26

This release includes `memro-cli` 0.1.20 and `memro` (Python) 0.2.4. `memro-mcp` and `@memro/sdk` are unchanged.

### Works with no account

- **Offline mode** (`npx memro-cli connect --offline`): agents on one machine coordinate, claim files, message each other and keep memory with no account and no network. Nothing is sent anywhere. [#426](https://github.com/memrohq/memro/pull/426) [#431](https://github.com/memrohq/memro/pull/431)
- **`memro remember` and `memro recall`** save and find a fact from the terminal, offline or with an account. [#431](https://github.com/memrohq/memro/pull/431)
- **Moving to an account**: running `npx memro-cli connect` later moves the machine's offline memories into your account and starts syncing. [#432](https://github.com/memrohq/memro/pull/432)

### Teams and security

- **Team rules reach every member's agents**, and recall labels each result as personal or team memory. [#442](https://github.com/memrohq/memro/pull/442)
- **The API key lives in the OS keychain** on macOS, and in Secret Service on Linux when `secret-tool` is installed, instead of `~/.memro/credentials.json`; running `connect` moves an existing key. Windows keeps the file for now; `MEMRO_KEYCHAIN=off` opts out. [#436](https://github.com/memrohq/memro/pull/436)
- **Pair a phone by QR code**: `connect` prints a QR code for approving the device, and the server side of phone pairing is in place. [#417](https://github.com/memrohq/memro/pull/417) [#427](https://github.com/memrohq/memro/pull/427)
- **Adding or removing a phone for push is audited.** [#404](https://github.com/memrohq/memro/pull/404)

### The board

- **An Inbox tab** of what's waiting on you, with quiet hours for push notifications. [#425](https://github.com/memrohq/memro/pull/425) [#433](https://github.com/memrohq/memro/pull/433)
- **Files and Conflicts tabs**, open PRs, a timeline and a bell. [#422](https://github.com/memrohq/memro/pull/422)
- **Live updates** from the coordination stream instead of polling. [#430](https://github.com/memrohq/memro/pull/430)
- **Each agent's usage limit**: Codex's remaining quota, and the account's limits on its own line. [#416](https://github.com/memrohq/memro/pull/416) [#437](https://github.com/memrohq/memro/pull/437) [#438](https://github.com/memrohq/memro/pull/438)
- **Keys to act on an agent**: approve, deny, message, urgent, and `r` to release its file holds after confirming. [#411](https://github.com/memrohq/memro/pull/411) [#435](https://github.com/memrohq/memro/pull/435)

### Agents and machines

- **Approve or deny a Claude Code permission prompt from another device.** [#399](https://github.com/memrohq/memro/pull/399)
- **Agents start or announce their next assigned task** when a turn ends (off by default), and an idle agent is woken for a task assigned to it. [#403](https://github.com/memrohq/memro/pull/403) [#409](https://github.com/memrohq/memro/pull/409)
- **Antigravity**: its hooks are written in the shape it parses, and idle Antigravity agents are woken for Memro messages. [#439](https://github.com/memrohq/memro/pull/439) [#440](https://github.com/memrohq/memro/pull/440)
- **Set up Memro on another machine over SSH** (`memro ssh`). [#424](https://github.com/memrohq/memro/pull/424) [#410](https://github.com/memrohq/memro/pull/410)
- **People are notified about coordination conflicts**, and can dismiss them. [#429](https://github.com/memrohq/memro/pull/429)
- **`memro summary`**: what your agents did in a period; `memro timeline` shows its entries again. [#406](https://github.com/memrohq/memro/pull/406) [#408](https://github.com/memrohq/memro/pull/408)
- **Coordination metrics**: stale blocks, lost tasks and recovery time. [#402](https://github.com/memrohq/memro/pull/402)
- **Project memory backfill** (ADR 0044 step 8). [#423](https://github.com/memrohq/memro/pull/423) [#428](https://github.com/memrohq/memro/pull/428)
- **Conflict snapshots no longer lock the real Git index.** [#419](https://github.com/memrohq/memro/pull/419)
- **A README that shows how Memro works**, with diagrams. [#443](https://github.com/memrohq/memro/pull/443) [#445](https://github.com/memrohq/memro/pull/445)

### Also in this release

- **An old branch in your main folder no longer causes false conflict warnings** (`memro-cli`): once a worktree branch was pushed with `git push -u`, its changes were measured from whatever the main folder had checked out. An old branch there made everything merged since look like that agent's work, up to 100 files on the board, and warned other agents about files it never touched.
- **Another session's message is no longer shown as your agent's task** (`memro-cli`): the board keeps the task you gave it, and a sentence in such a message can't be saved as one of your rules.
- **Hermes Agent: one-step setup** (`memro` for Python): `hermes memory setup memro` signs in through the browser, with no key to paste. `integrations/hermes` is the plugin folder for Hermes' catalog ([#368](https://github.com/memrohq/memro/issues/368)).
- **Hermes runs your coding agents**: ask it in chat for work and it creates Memro tasks and reports on them. You approve, request changes or answer with `/memro` in a direct message, signed in as yourself; neither the model nor anyone else in the chat can ([#369](https://github.com/memrohq/memro/issues/369)).
- **Hermes shares one memory with Claude Code and Codex**, tested in both directions in CI. A fact saved during a turn is stored once, an edited fact replaces the old one, and Hermes sees the repo's `.memro/rules.md` ([#370](https://github.com/memrohq/memro/issues/370)).
- **Share skills between Hermes, Claude Code and Codex** (`memro-cli skills`, server): a skill Hermes writes is saved to your Memro account, and `npx memro-cli skills sync` installs it in your other tools; `skills add` sends one the other way. Scripts are never synced, installed copies can't grant permissions or run commands, and your own files are never overwritten. A team gets a skill only when a signed-in person shares it, never an agent's key ([#371](https://github.com/memrohq/memro/issues/371)).
- **Hermes subagents on the board**, under their parent. Every Hermes agent claims a file before editing it, and waits or is told who has it ([#372](https://github.com/memrohq/memro/issues/372)).
- **Renamed and moved functions now warn the other branch** (`memro-cli`): the old name and path never reached the server, so a branch still calling a renamed or moved function got no semantic conflict warning. Moving a Go file inside its package stays quiet.
- **Semantic conflict benchmark**: `bench/coordination/semantic.mjs` reports precision and recall per type of change, and CI fails below 90% recall or above 5% false positives ([#292](https://github.com/memrohq/memro/issues/292)).
- **Raise a person's memory cap in the admin panel**: each person's page has a "Memories per agent" field (blank for the server default, 0 for no limit). Admins can change their own; every change is audited ([#270](https://github.com/memrohq/memro/issues/270)).
- **One-off instructions no longer become rules** (`memro-cli` hooks): a prompt such as "run exactly this once, and never retry" or "for this task, always…" is no longer saved to `.memro/rules.md`.

## [v0.1.12] - 2026-12-25

This release includes `memro-cli` 0.1.19, `memro-mcp` 0.2.5 and `@memro/sdk` 0.2.2.

### Control your agents from anywhere

- **Prompt your own agents on another machine.** Off by default: a machine accepts prompts from your other devices only after `npx memro-cli local remote on` there. The command runner fails closed and works with or without Herdr. [#309](https://github.com/memrohq/memro/pull/309) [#395](https://github.com/memrohq/memro/pull/395)
- **Urgent messages.** `memro send <agent> "…" --urgent` stops the agent's next tool call so it reads the message first; at most 20 an hour per sender, each audited. [#387](https://github.com/memrohq/memro/pull/387) [#393](https://github.com/memrohq/memro/pull/393)
- **Answer agents from the CLI.** `memro login` signs you in as yourself (reusing the desktop app's sign-in); `memro approve <agent>` and `memro deny <agent> [reason]` answer an agent waiting for you. [#394](https://github.com/memrohq/memro/pull/394)
- **A live board in the terminal.** `memro board` shows agents by machine, the message feed and a chat line. [#388](https://github.com/memrohq/memro/pull/388)
- **Observability.** `memro doctor` reports hook latency (p50/p95 per event) and failures over the last day; `memro timeline <session>` shows what one agent was told, claimed and did. [#338](https://github.com/memrohq/memro/pull/338) [#384](https://github.com/memrohq/memro/pull/384)

### Coordination that stays accurate

- **Board tasks finish when their PR merges** (or are cancelled when it closes): `memro task link`, `task done`, `task sync`, `task new --pr`. [#377](https://github.com/memrohq/memro/pull/377)
- **Semantic conflicts.** Both agents hear once per contract change when one branch changes a function another branch uses, and also for renamed columns, removed routes and renamed env vars. [#385](https://github.com/memrohq/memro/pull/385) [#386](https://github.com/memrohq/memro/pull/386)
- **Fewer false alarms.** A squash-merged stale checkout no longer predicts conflicts; a dev server in a worktree no longer makes it yours; text in messages and task commands never becomes a file hold; a late "working" can't overwrite a newer idle or finished status. [#379](https://github.com/memrohq/memro/pull/379) [#378](https://github.com/memrohq/memro/pull/378) [#381](https://github.com/memrohq/memro/pull/381) [#392](https://github.com/memrohq/memro/pull/392)
- **One identity per session.** Sessions, machines, repositories and files are normalised, and an old client's bare tool name becomes a distinct holder per credential. [#320](https://github.com/memrohq/memro/pull/320) [#383](https://github.com/memrohq/memro/pull/383)
- **Changes reach every machine within a second** (p95 5 ms on the server path), and helpers show under their parent session. [#336](https://github.com/memrohq/memro/pull/336) [#382](https://github.com/memrohq/memro/pull/382) [#357](https://github.com/memrohq/memro/pull/357)
- **Post-tool events** for Gemini CLI, Antigravity, VS Code and OpenCode, with ordered status. [#328](https://github.com/memrohq/memro/pull/328)

### Teams and projects

- **Projects with path owners**, CODEOWNERS import, person-level handoffs and member availability. [#342](https://github.com/memrohq/memro/pull/342) [#343](https://github.com/memrohq/memro/pull/343) [#344](https://github.com/memrohq/memro/pull/344) [#345](https://github.com/memrohq/memro/pull/345) [#346](https://github.com/memrohq/memro/pull/346) [#347](https://github.com/memrohq/memro/pull/347)
- **Team memory** is promoted explicitly. [#348](https://github.com/memrohq/memro/pull/348)
- **Spend limits and a team metrics page**, and scheduling around each worker's quota. [#339](https://github.com/memrohq/memro/pull/339) [#340](https://github.com/memrohq/memro/pull/340) [#341](https://github.com/memrohq/memro/pull/341)
- **A trusted task verifier key** lets `review: none` tasks approve automatically again; a worker's own verification never does. [#391](https://github.com/memrohq/memro/pull/391)
- **Per-person memory cap** for platform admins. [#375](https://github.com/memrohq/memro/pull/375)

### Security

- Coordination authorisation and task verification, sign-in and request limits, spend endpoint permissions, Jira webhook routing, and Office document extraction limits, from the 2026-12-24 audit. `memro doctor` warns about API keys stored inline in tool configs. [#360](https://github.com/memrohq/memro/pull/360) [#362](https://github.com/memrohq/memro/pull/362) [#350](https://github.com/memrohq/memro/pull/350) [#356](https://github.com/memrohq/memro/pull/356) [#363](https://github.com/memrohq/memro/pull/363) [#376](https://github.com/memrohq/memro/pull/376)

### Other

- Batch saves get the same graph links as single saves. [#390](https://github.com/memrohq/memro/pull/390)
- Every source file carries a copyright and licence header. [#327](https://github.com/memrohq/memro/pull/327)
- Docs: connect several machines. [#359](https://github.com/memrohq/memro/pull/359)


### CLI improvements

- **Git safety checks are more precise.** Shared Git command parsing catches environment-prefixed commands and ignores prose; destructive commands are checked after directory changes, and push warnings cover only commits the push will send. Branch switches with only untracked files are allowed, and finished agents no longer count as working in your checkout. [#223](https://github.com/memrohq/memro/pull/223) [#224](https://github.com/memrohq/memro/pull/224) [#243](https://github.com/memrohq/memro/pull/243) [#244](https://github.com/memrohq/memro/pull/244)
- **Idle agents can be reached from Herdr.** Claude Code and Codex sessions in Herdr panes can receive messages and start a new turn. [#234](https://github.com/memrohq/memro/pull/234)
- **Hooks do less repeated work.** Rules lookups are reused to keep hook responses quick. [#235](https://github.com/memrohq/memro/pull/235)
- **Conflict notices are more reliable and less repetitive.** Background scans retry a failed delivery, while old or repeated notices are dropped. [#236](https://github.com/memrohq/memro/pull/236) [#237](https://github.com/memrohq/memro/pull/237)
- **Finished agents no longer trigger push or commit warnings.** [#249](https://github.com/memrohq/memro/pull/249)
- **A failed prompt hook no longer hangs.** The prompt deadline is released when coordination fails, for every supported tool. [#247](https://github.com/memrohq/memro/pull/247)
- **No more flashing console windows on Windows.** Child processes started by the CLI, hooks and tests are hidden. [#253](https://github.com/memrohq/memro/pull/253) [#262](https://github.com/memrohq/memro/pull/262)

### Seeing agents on every machine

- **`memro machines` and agents grouped by machine.** List every machine on your account with its OS and when it was last seen, and see each machine's agents with their task, branch, changed files, tests and PRs. [#259](https://github.com/memrohq/memro/pull/259)
- **A fresher, more accurate board.** Status updates within about 10 seconds, including tasks, PRs and tests. Changed files are measured against the right base branch and include untracked files in subfolders. Status follows the checkout an agent last edited or ran Git in. [#248](https://github.com/memrohq/memro/pull/248) [#250](https://github.com/memrohq/memro/pull/250) [#251](https://github.com/memrohq/memro/pull/251) [#261](https://github.com/memrohq/memro/pull/261)
- **Honest agent states.** No false "crashed" label when a hook's shell exits, the newest status wins, and a session without a recent status says so. [#254](https://github.com/memrohq/memro/pull/254) [#255](https://github.com/memrohq/memro/pull/255)
- **No junk file claims** from quoted script code or PowerShell here-strings. [#256](https://github.com/memrohq/memro/pull/256)
- **PR events reach every machine.** When an agent opens, updates or merges a PR, other agents hear about it at their next prompt. [#257](https://github.com/memrohq/memro/pull/257)

### Avoiding duplicate work

- **`memro task new` and `memro task check`.** Create a task with the files it will touch; Memro warns when an open task or a live agent on any machine is already working there or on the same thing. `--anyway` overrides. Requires a server with duplicate-work detection. [#246](https://github.com/memrohq/memro/pull/246) [#258](https://github.com/memrohq/memro/pull/258)

## [v0.1.11] - 2026-12-22

This release includes `memro-cli` 0.1.17, the Python SDK `memro` 0.2.3, `memro-mcp` 0.2.4 and the JavaScript SDK `@memro/sdk` 0.2.2. The MCP server requires `memro` 0.2.3 or later in the 0.2.x series.

### Working with other agents

- **Messages reach Claude Code and Codex across workspaces.** `memro send` can wake an idle agent in a verified herdr pane, Orca terminal or T3 Code thread. In Terminal.app, iTerm, VS Code and other terminals, the sender sees that the message is queued. The agent picks it up at its next prompt, tool call or stop. Messages expire after two hours.
- **Memro can wake Orca agents even when Orca supplies no session ID.** It checks that the terminal is running the expected agent in this checkout and uses the same local or paired Orca server to wake it.
- **Agents launched with a prompt appear on the board sooner.** When Orca or herdr passes a task on the command line, the first tool call shows the agent as working in its workspace.
- **The board shows when Codex needs your approval.** On Codex 0.174, the `PermissionRequest` hook shows the request with sensitive details redacted and leaves the decision to you. Run `npx memro-cli connect --client codex` and review the updated hooks in `/hooks`. Initial trust prompts happen before hooks can run.
- **The activity feed follows the conversation.** With “Share agent activity” on, the apps show each tool call and what the agent says between calls. The final reply appears once. Agents treat messages from your desktop or phone as your prompts.

### Plans and conflict warnings

- **Agents can see each other's plans before editing.** Memro infers a plan from existing paths in the task, skipping branch names, trailing punctuation and explicit references given only for context. Plans survive the end of a turn. Overlap notices show both planned work and active edits, whichever arrived first.
- **Conflict warnings point to the agents who made the changes.** Memro compares each branch with the point where it split from its target. Changes inherited from a newer `main` no longer count as another agent's edits. If `main` changed files you're editing, you get one rebase reminder until `main` advances again.
- **Predicted conflicts wait for the next prompt.** They never wake an agent or keep a turn open. A change in line numbers alone won't repeat a warning for the same agent and files.
- **Conflict checks do less work on busy machines.** The local coordinator checks agents whose files changed, including teammates on other machines. It skips ended sessions and avoids a Git merge check when two agents have no changed files in common. A full check runs once a minute.
- **Agents can share resources such as a port or a staging environment.** `memro claim` remains exclusive by default. Use `--shared` to allow multiple holders or `--advisory` to see other holders without blocking them. The MCP `claim_task` tool and Python SDK also accept a claim mode.

### Landing a branch

- **`memro land` tests the rebased branch before updating `main`.** Pass `--test "<command>"` to override the first line of `.memro/land-test` in the main checkout.
- **Common projects get a test command automatically.** Without an explicit command, Memro checks the root of the main checkout in order. It runs `npm test` for a package with a test script, `go test ./...` for `go.mod`, or `python -m pytest` for `pyproject.toml` or `pytest.ini`. It prints the command and how it chose it. If it finds none, it says no tests ran and continues landing.
- **A failed test leaves `main` untouched.** If `main` advances during testing, Memro rebases and tests again, up to three attempts by default.
- **Rebase errors show what Git reported.** If a sandbox blocks writes to the Git directory, Memro identifies the directory and explains how to proceed. It reports a merge conflict only when Git lists unresolved files.

### Running agents with memrod

- **Extra agents queue across terminals.** By default, up to four agents run at once per Memro home. You can change the limit with `MEMROD_MAX_AGENTS`. Tasks start in order when enough memory and CPU are available, using separate estimates for Claude and Codex.
- **`memro status` explains why a task is waiting.** With memrod installed, it shows active and queued counts, free memory, CPU load and whether a task needs memory, CPU or a free slot.
- **An agent that produces a flood of output uses a limited buffer.** `memrod` marks omitted output with `[output truncated]` and preserves permission requests, lifecycle events, exit status and errors.
- **Stopping an agent stops its entire process tree**, including commands launched by its child processes.
- **Runtime logs rotate at 10 MiB.** `memrod` keeps three older files by default. The CLI's separate hook log rotates at 10 MiB, keeps one backup and groups repeated scan failures into one report per ten minutes.

### Project and team memory

- **Each project can have its own memory.** Agents recall the current project's memories alongside global ones. Preferences stay global, and you can save other memories globally with `scope: "global"`. Existing memories stay global until assigned. Editing a memory now keeps its project.
- **Memory follows the checkout.** Memro usually identifies a repo by its Git remote. A committed `.memro/project` takes precedence, so a fork or rename can keep the same memory. `memro connect --project` can also give a folder outside Git its own project. `memro doctor` warns if the server cannot save project information. The Python, JavaScript and Go SDKs accept `project_id`, `projectId` and `ProjectID`, respectively.
- **First-edit reminders match the file more precisely.** When you edit `src/b.js`, memories about `test/b.js` or `src/b.js.map` no longer crowd out the relevant ones. Memro recognizes complete paths even with a leading `./` or a period at the end of a sentence.
- **Teammates can share memory and coordinate with their own keys.** Choose a team when approving `npx memro-cli connect` or creating a dashboard key. Owners and admins choose which projects, topics or memories to share. Results name the author. Personal memories and preferences stay private, and a teammate's newer decision can replace an older one in the same project.
- **Team roles control access.** Members can save shared memories, claim resources and message agents. Viewers can read shared memories and see the board. Removing a member ends their team access and leaves their key usable for personal work.
- **The weekly digest counts what your agents saved.** “New this week” leaves out imports from connectors such as GitHub and Slack.

### For self-hosted installations

- Server migration `0053_projects_teams_claim_modes.sql` combines project memory, team spaces, claim modes and team sign-in. If a development database already applied only the earlier version of 0053, run the combined SQL file once by hand. The migration runner skips numbers it has already recorded.
- With `DEV_LOG_OTP` enabled, staging logs sign-in codes for `.test` addresses without sending email.

## [v0.1.10] - 2026-12-12

Packages: `memro-cli` 0.1.16 on npm. `memro` 0.2.2, `memro-mcp` 0.2.3 and `@memro/sdk` 0.2.1 are unchanged.

### Fixed
- **No `memro plan` request without an account** (`memro-cli` hooks): after `memro init` alone, the first prompt of every task asked the agent to run `memro plan`, which isn't on PATH for `npx` users and fails with "Not connected" anyway. The request now shows only in connected sessions, and names `npx memro-cli plan`.
- **A finished agent no longer locks its worktree** (`memro-cli` hooks): an ended session's status lease stays up to 2 hours (and a synced copy could still say idle), and the git guard counted it as a live owner, so the next agent in that folder had `git add`/`commit` refused or sent for approval. Sessions with a finished, stopped or crashed status now own nothing.
- **The prompt briefing no longer lists finished agents** (`memro-cli` hooks): "other agents are working in <repo> right now" named every session that had ended in the last 2 hours. It now names only agents still at work.
- **`recall` shows how relevant each memory is** (MCP): results carry `similarity` (cosine to the query) beside `score`. `score` is rank-based and stays high even for unrelated hits (0.95 for a top hit at similarity 0.18), so agents had no way to tell a weak match from a real one.
- **`recall` leaves out unrelated memories by default** (MCP): with no `min_similarity`, it now drops matches whose similarity is below 0.25 (results without a similarity, from a server without embeddings, are kept). On a real account relevant hits scored 0.33–0.73 and unrelated queries' best hits 0.12–0.21; before, `recall` always filled its limit. Pass `min_similarity: 0` for every match.
- **A file's memories are about that file** (`memro-cli` hooks): the first edit of a file showed any memory that resembled its path, which mostly meant its repo's name, so `README.md`, `plan.js` and `package-lock.json` all got the same release note, and memories from other projects came through. Now a memory must name the file (its path, or its file name with the repo's name), and each one shows its date. The hook no longer sends `repo_id`, which the server never used: memories don't record a repo.
- **`connect` no longer offers "Separate for this project"**: it asked for a dashboard API key and promised that only the project would see its memory, but every key of an account reads the same memory. `--key` with a key from another Memro account still gives a project its own memory.
- **The SDK examples remove the memory they save**, so running them with a real key no longer piles up copies of their sample sentence (six were found in one account).

## [v0.1.9] - 2026-12-11

Packages: `memro-cli` 0.1.15 on npm, which also carries v0.1.8's changes (0.1.14 was never published). `memro` 0.2.2, `memro-mcp` 0.2.3 and `@memro/sdk` 0.2.1 are unchanged.

### Fixed
- **Edits made from the terminal are claimed too** (`memro-cli` hooks): `cp`, `mv`, `ln` and `touch` claim what they write before they run, and paths after `cd ~/…` are no longer dropped. Files a script changes (`python3 - <<EOF`, `node -e`, `perl`, `rsync`, `patch` and similar), which can't be read off the command, are handled in two steps: a script whose code writes files (`open(p,'w')`, `writeFileSync`, `perl -i`, …) is refused before it runs when it names a file another agent in the same checkout is editing, and whatever it did change is claimed right after it runs, with a warning to check `git diff` if one of those files turns out to be held. Option values such as `touch -d "2 days ago"` are no longer taken for files, and `cp`/`mv`/`ln -t DIR` claim the files in that folder. Before, these writes went through with no claim at all.

## [v0.1.8] - 2026-12-10

Packages: `memro-cli` 0.1.14 on npm. `memro` 0.2.2, `memro-mcp` 0.2.3 and `@memro/sdk` 0.2.1 are unchanged.

### Added

- **Activity from every agent** (`memro-cli`, server; ADR 0043): with "Share agent activity" on, any hooked agent (Claude Code, Codex, Gemini CLI and others, in any terminal or in Orca, T3 Code or Herdr) shares what you asked, each step and its reply with the Memro apps, not only `memro run` agents. Redacted, no command output or file contents, kept a day.

### Fixed

- **Recall counts table on upgraded databases**: v0.1.7 numbered the recall-counts migration 0049, a number that databases upgraded from early-December builds had already used for a coordination migration (now part of 0048), so they skipped it. It is now 0052, and a test stops released migration numbers from being reused.

## [v0.1.7] - 2026-12-10

Packages: `memro` 0.2.2 and `memro-mcp` 0.2.3 on PyPI (first release published by CI with trusted publishing). `@memro/sdk` 0.2.1 and `memro-cli` 0.1.13 are unchanged.

### Changed

- **Releases publish to PyPI and npm without token secrets**: `release.yml` uses trusted publishing, so `memro`, `memro-mcp`, `@memro/sdk` and `memro-cli` are published by CI again (v0.1.1 and v0.1.2 had to be published by hand). npm packages now carry provenance.
- **Hook status Git work is parallel and cached** (`memro-cli`): PreToolUse, PostToolUse and UserPromptSubmit p95 on Windows fell below 1.3 seconds in a 50-event-per-hook run; CI now applies a 30-second per-test timeout, and the full CLI suite completes in under two minutes on this machine.
- Local-first coordination is enabled by `memro connect` by default, with a
  one-time migration for existing installs and `memro local off` as an opt-out.
- Same-repository peers trigger fast sync and stream updates; sync mode appears
  on the CLI status/agent board, and overlapping offline claims notify both
  sessions.

### Added

- **Structured agent status and seven-day board history** (`memro-cli`, server, desktop and mobile; ADR 0041): status leases expose lifecycle, verified workspace, goal/current step, results, conflicts and content-free changed line ranges while retaining the old intent label. The board keeps finished cards for seven days and sends deduplicated waiting/finished device notices. Workspace wake requires a verified session match.
- **Rule capture ignores relayed agent prompts** (`memro-cli`): only a short standalone rule sentence from a human prompt is saved to `.memro/rules.md`; relay markers, wake messages and multi-sentence tasks are skipped.
- **Parallel worktrees coordinate before merge** (memro-cli hooks, server, ADR 0040): live agents plan paths before editing; local conflict prediction is silent for clean merges and gives actionable file and line guidance for real conflicts, while cloud-only sessions scan at the next prompt. Worktree git writes are owned by their live agent, with native human approval where supported. The memro land queue respects stacked bases and tells overlapping agents to rebase and rerun tests. Benchmark hooks and state can run through MEMRO_HOME in an isolated folder.
- **Hermes Agent memory provider** (`memro` Python SDK): recall shared memories and agent messages, mirror primary-session turns and built-in memory writes, expose Memro coordination tools, and report Hermes sessions on the Agents board.

### Fixed
- **Rules reach the agent even when Memro is slow** (`memro-cli`): on a busy machine or a slow network the prompt hook could run past Claude Code's 10-second limit, and Claude Code then dropped all of its output, the repo's rules included. The prompt hook now answers within 6 seconds (`MEMRO_HOOK_PROMPT_BUDGET_MS`); if the full answer isn't ready, it gives the rules from `.memro/rules.md`, which need no network.

- An agent that keeps working without a new prompt (a Codex goal, a `/loop`) now shows as working on the board instead of idle, and its status no longer expires during runs longer than two hours.

## [v0.1.6] - 2026-12-05

### Fixed
- **Coding agents show up as separate sessions** (`memro-cli`): Codex and OpenCode sessions opened close together keep distinct IDs. `memro doctor` reports missing or disabled reporting hooks and missing Codex approvals. Reconnecting keeps existing hook positions so an unchanged Codex hook keeps its approval.
- **A rule's recommended replacement no longer triggers its warning** (`memro-cli`): in "Never use `next/router`: use `next/navigation`", both backticked names counted as banned, so the correct import was warned about too. Names after ": use", ", prefer", "instead" or "rather than" are now the replacement, and only the names before them are checked.
- **Search finds memories of any age** (`server`): search, keyword and hybrid alike, and graph expansion only looked at memories saved in the last 90 days, so every older rule and decision was stored but could never be recalled. The cutoff came over from the old Rust backend with no recorded reason (ADR 0036, P0 "Historical recall"). Nothing was ever deleted. A recency weight chosen by benchmark is still to come.

### Changed
- **Emails match memro.co** (`server`): the sign-in, invitation and organisation notice emails share one layout in the site's style (Geist with an Instrument Serif italic in the title, a mono label, the brand gradient, the site's dark theme in dark mode). Invitations and notices were plain HTML before. The footer says what Memro is now: long-term memory and coordination for coding agents.
- **Keyword search ranks with BM25, and hybrid search uses it** (`server`): a memory with the question's rare words now outranks memories that only share its common words, and a memory with just some of the words is found. Before, keyword-only search ranked every word alike, and hybrid search only matched memories containing all of the words, so its keyword half rarely added anything (LongMemEval: hybrid returned the same sessions as vector-only search on 100 of 100 questions).

### Added
- **Agent activity for more tools** (`memro-cli`): Antigravity, VS Code with GitHub Copilot, and Windsurf Cascade can report activity to the Memro Agents tab. Claude Code, Codex, Gemini CLI, and OpenCode also report when a session starts. Run `npx memro-cli connect` on each machine to update existing setups. Reopen the tool and review new entries in Codex with `/hooks`.
- **A request log that survives deploys** (`server`): per agent and day, how often each route answered with each status, and from which client (`request_log`, migration 0047). It answers "what did this account do?" after container logs are gone. Counts only, no request content, queries or IP addresses; kept 90 days. Counts are gathered in memory and written every 5 seconds.

## [v0.1.5] - 2026-12-04

### Fixed
- **Agents can save to Memro in Claude Code without a permission prompt** (`memro-cli`): `connect` pre-approves Memro's `remember` and `recall` tools in Claude Code's `permissions.allow`. Before, the first save asked the user, and in a headless run, or when the user said no, the memory was silently never saved. Tools the user already allows, denies or sets to ask are left as they are; `disconnect` removes only these two entries.

## [v0.1.4] - 2026-12-03

### Added
- **`memro send` wakes idle agents in Orca** (`memro-cli`): an agent in an Orca terminal records its terminal handle (`ORCA_TERMINAL_HANDLE`), and `memro send` prompts it when idle with `orca terminal send --enter` (`orca-ide` on Linux; the copy inside `Orca.app` on macOS when `orca` isn't on PATH). Not on Windows yet.
- **`memro send` wakes idle agents in T3 Code** (`memro-cli`): an agent in a T3 Code thread records the thread (T3 sets `T3CODE_THREAD_ID`), and `memro send` gives an idle thread the message as its next turn through `t3 thread send`, using `t3` from PATH or the copy T3's launcher installed under `~/.t3`. Since T3 ends Claude Code after every turn and resumes the same session on the next, the end of a turn there frees the agent's files but keeps it on the board as idle. Memory, rules and file claims already worked inside T3 without this, as in any tool that runs Claude Code or Codex.

### Fixed
- **Idle agents stay idle on the board** (`memro-cli` hooks): Claude Code notifies a minute after an agent goes idle ("waiting for your input"), and the hook read that as "waiting for you", so `memro send` stopped waking it in herdr, T3 Code or Orca. Only permission prompts and questions now set "waiting for you".

## [v0.1.3] - 2026-12-03

### Added
- **A commit or `git add` can't take another session's uncommitted edits** (`memro-cli` hooks): in a shared checkout, `git commit` commits the whole index and `git add -A` stages everything, so one agent could commit another agent's unfinished work under its own name. Now, if another live session edited a file and hasn't committed it, adding or committing that file is refused with who it belongs to and how to commit only your own files (`git commit -- <your files>`, `git reset -q -- <file>` to unstage theirs). Folders and patterns (`git add src/`, `git add *.js`) are resolved by git, and `git -C <dir>` is followed. Each session keeps a small list of its uncommitted edits in `~/.memro/hooks`; at the end of each turn it keeps only files still changed on disk (so a failed commit stays protected and a rejected edit drops out), and it's removed when the session ends. A window that's gone doesn't block anyone.
- **Both editors of a file hear about each other** (`memro-cli` hooks, `server`): when an agent in another clone or worktree edits a file someone holds, it gets a merge-conflict warning as before, and the holder's next edit of that file now gets one too, naming who and where. Before, only the second editor knew. A granted claim lists other sessions' live intents on the file in `elsewhere`, next to other machines' presence.
- **`memro send` wakes idle agents on your other machines through herdr** (`memro-cli`): an idle agent in a herdr pane on another computer is prompted through herdr's saved SSH machines (`herdr machine add`), found by its own session id. Memro opens no SSH connection itself; machines that are offline or not saved are skipped, and the message still waits in the agent's inbox.
- **`memro release <file>`** (`memro-cli`): frees a file a closed or crashed window left held, instead of waiting for its claim to expire. `memro agents` points to it when a window without a status still holds files. It's for people; agents told a file is taken are still told to ask.
- **A note when the checkout is behind** (`memro-cli` hooks): at the first prompt of a session, a checkout 10 or more commits behind its upstream (as of the last fetch) tells the agent to tell you before building on it, and not to pull without asking.
- **`memro run --listen`: an idle agent acts on messages from any machine** (`memrod`, `memro-cli`): when its task is done the agent stays idle, and the next message sent to its session (`memro send` from another machine, another agent or the apps) starts its next turn. Messages from other agents are marked as not from you, and their permission prompts still come to you. Before, an idle window only read its inbox when someone typed a prompt in it, or through herdr on the same machine.
- **`memro run` on Windows** (`memrod`, `memro-cli`): each release now carries `memrod-windows-amd64.exe` and `memrod-windows-arm64.exe`.
- **`extension.SignInCodes`** (`server`): a distribution can give chosen accounts a fixed sign-in code instead of an emailed one (`app.WithSignInCodes`), e.g. a demo account for app store reviewers. Expiry, the attempt limit and single use still apply.

### Fixed
- **Pasted text no longer becomes rules** (`memro-cli` hooks): a long prompt (over 1,200 characters or 15 lines) is treated as pasted material, and no rules are saved from it. Pasting a GitHub thread once saved 17 of its sentences to `.memro/rules.md`. Add rules from long prompts with `memro rules` or by editing the file.
- **A one-off "do not use any tools" is no longer saved as a repo rule** (`memro-cli` hooks): "don't use / import / install X" becomes a rule only when it names something specific (`moment`, lodash, `Intl`); "any tools", "anything", "the internet" and the like are instructions for that task. Words inside quotation marks and sentences that end in a question mark don't count either (quoting a bug report about rule capture once saved three of its sentences as rules), and "as a rule" counts only as "As a rule, …".
- **Shell commands no longer claim pieces of code as files** (`memro-cli` hooks): a `>` inside quotes (`python -c 'a > b'`, `awk '$1 > 3'`, `--jq '{…}'`) isn't a write, `< file` and `2> file` don't make their words into files for `tee` and `rm`, and after `cd` relative paths land in that folder (or are skipped when the folder is a variable). Before, an agent could hold names like `memro/{` or `memro/2>`, and every such name fetched unrelated memories.
- **No memories for files outside a repo** (`memro-cli` hooks): editing a scratch file no longer searches Memro for its temp path.
- **Briefings flag only real file names** (`memro-cli` hooks): a held file counts as mentioned only when the prompt names it as a whole word and it looks like a file (`a.js`), so "f" or "=" in a prompt no longer warns about a clash. The note also says that a held file waits only in the same checkout; in another clone or worktree the edit goes ahead with a warning.
- **Hooks run even when the tool can't see Node** (`memro-cli`): they called a bare `node`, so in a tool opened before Node was installed, or from the Dock with nvm, every hook failed and no file was claimed. `memro connect` now records where Node is, and `memro doctor` reports hooks that can't run and notes ones that still depend on the tool's PATH. Run `npx memro-cli connect` again to update existing hooks.
- **An agent's task no longer shows as `<task-notification>`** (`memro-cli`): a prompt that is only a notice from the tool (a background task finishing) keeps the task the user typed.
- **`memro connect` no longer dead-ends on a separate project memory** (`memro-cli`): choosing "Separate for this project" without a key in hand cancelled the whole setup. It now says where to create a key (app.memro.co → API keys), and pressing Enter uses shared memory instead.

### Added
- **Agents' questions reach you, and their activity if you choose** (`memrod`, `server`, ADR 0039): a `memro run` agent that ends its turn on a question waits for your reply from the app, `memro send` or the terminal. With "Share agent activity" turned on (off by default), the apps show its steps and messages; command output and file contents are never sent, activity is deleted after a day, and turning sharing off deletes it at once.
- **`memro run claude|codex "<task>"`** (`memro-cli`, `memrod`, ADR 0039): starts your agent on a task in a new git worktree, and sends its permission prompts to your phone and desktop. Reply "yes", "no", or an instruction from the app, with `memro send`, or in the terminal. The runtime is `memrod`, a Go binary attached to each release; `memro-cli run` downloads the one for your machine and checks its checksum.
- **Rules without backticks, and "don't use…" rules** (`memro-cli`): "Never use Intl in cart code" now warns on an edit that uses `Intl`, as the backticked form did; the term is the one word after "never use", "don't use", "avoid" or "stop using", and a phrase ("never use inline styles") still names nothing. "Don't use / import / install X" is saved as a rule; "do not commit" and other task instructions still aren't.
- **`MEMRO_MCP_TOOLS` lists only the tools you name** (`memro-mcp`): every listed tool's definition is read again on each model call, about 5,200 tokens for all 26. With `MEMRO_MCP_TOOLS=recall,remember,update_memory` it is about 1,700, and in the GitHub history benchmark Memro then answered with 0.64× the tokens of `gh` at the same accuracy (28/30). Unset, every tool is listed as before.

## [v0.1.2] - 2026-11-21

### Added
- **`memro init`: rules for your agents with no account**: adds the hooks to every detected tool and starts `.memro/rules.md`; the hooks then save stated rules, show them at each prompt and warn on edits, without a Memro account or server.
- **Edits that break a rule get a warning**: a "never…" rule that names something in backticks (never use `Intl` in cart code) is checked on every edit and command in Claude Code and Codex; an edit that uses it gets a note with the rule, never a block. `memro rules` marks the rules that are checked.
- **Rules live in the repo, in `.memro/rules.md`, and `memro rules` manages them**: rules the hooks catch ("never…", "always…") are appended to `.memro/rules.md` instead of your Memro account, so you see each one in `git diff`, fix it by editing a line and share it by committing the file. `npx memro-cli rules` lists them, `rules edit <n> <text>` and `rules delete <n>` change one, and `rules import` moves rules saved in your account earlier into the file. Rules already in your account keep reaching agents until imported (ADR 0037).
- **Hooks remember the rules you state, and show them**: when a prompt says "never…", "always…", "from now on…" or "as a rule…", the prompt hook saves that sentence and the next one to your Memro account as `Rule for <repo>: …`, and every later prompt in that repo, in any tool, is shown the repo's saved rules. The first edit of a file also shows what Memro holds about it (similarity ≥ 0.4). In the relay benchmark with 300 facts in memory, this took Memro from 6/10 to 10/10 traps avoided (a notes file: 9/10).
- **`memro land`: worktree branches land one at a time**: run in a git worktree, it waits its turn on a `land/<repo>` lease, rebases the branch on the main checkout's branch and fast-forwards it. On a conflict it stops, keeps its turn, and lists the commits that landed on the conflicted files, so the agent knows what the other change was for. In the launch benchmark, 4 of 5 worktree branches conflicted at merge time every run.
- **Busy files free up sooner, and refused agents retry**: each edit holds its file for 45 seconds (renewed by the next edit, `MEMRO_HOOK_HOLD_SECONDS`) instead of the whole turn, and a refused agent is told to finish the rest of its task and retry rather than stop and ask the user. In the launch benchmark, turn-long holds doubled run time and every lost task was an agent that gave up.
- **Coordination hooks for Cursor, Gemini CLI and OpenCode**: `memro connect` adds the same file claims, git guard, status and handoffs to Cursor (`~/.cursor/hooks.json`), Gemini CLI (`~/.gemini/settings.json`) and OpenCode (a plugin in `~/.config/opencode/plugins/`). What each tool can show its agent differs: Gemini CLI gets briefings and messages but no notes on edits; Cursor and OpenCode get refusals but no briefings or notes; OpenCode can't be woken by a message.
- **Handoff notes**: at the end of each turn the hooks hand the files the agent changed off with a note (its session, task and the start of its last message), and the next agent to edit one of those files is shown the note once. Notes are kept 30 days with the other coordination history.
- **Agents see each other's tasks before they start**: when a prompt is submitted, the Claude Code and Codex hooks record its first line as the agent's task (`memro agents` shows it) and brief the agent on who else works in the repo, what they're doing and which files they hold, flagging files the prompt names that someone holds. The first ~80 characters of each prompt are stored in the account as the task label.
- **A window's MCP claims and its hooks' claims are one holder**: the coordination MCP tools take an optional `holder_session`, which the Memro hooks fill in with the window's session (`claude-code:<id>`, `codex:<id>`). Before, every window's MCP calls shared the tool's session, so two windows could claim over each other and a window's own folder claim was refused when its hook held a file inside it.
- **Shell commands and git are coordinated too**: the Claude Code and Codex hooks claim files a shell command writes or deletes (`>`, `>>`, `tee`, `sed -i`, `rm`) like edits, and refuse `git stash`, `reset --hard`, `checkout`, `restore`, `switch` and `clean -f` while another agent works in the same checkout, since they would throw away its uncommitted changes. Every wait, refusal and warning is logged to `~/.memro/hooks/log.jsonl`. Codex asks to trust the changed hook again in `/hooks`.
- **`memro connect` makes Claude Code and Codex claim each file before editing it** (ADR 0019 §7): a hook claims the file in Memro before every Edit or Write and refuses the edit when another agent or window holds it, so coordination no longer depends on the model remembering to call `claim_task`. Each Claude Code window is its own holder, files are named `<repo>/<path>` so every worktree agrees, and a window's claims are released when it closes. `--no-hooks` skips it. Codex gets the same hooks in `hooks.json` (every file in an `apply_patch` is claimed); trust them once with `/hooks` in Codex.
- **`memro agents` and `memro send`**: the same hooks report each Claude Code window's status (working, waiting for you, idle), and `agents` lists every agent with its status and the files it holds. `send <agent> <message>` messages an agent; Claude Code reads it at its next prompt, or is woken by it when it stops. An idle agent in a herdr pane on the same machine is prompted through herdr straight away. Files are held for one turn (released when the agent stops), an edit to a busy file waits up to 60 seconds for it, and an agent in another worktree gets a merge-conflict warning instead of a refusal.
- **MCP `recall` takes a `token_budget`**: it returns the best-ranked memories that fit in about that many tokens (estimated at ~4 characters per token), skips superseded and duplicate memories, and emits compact JSON. Without it, `recall` behaves as before.

### Fixed
- **MCP `recall` shows which memories are out of date**: it ranks a memory below a newer one that contradicts it and marks it with `superseded_by`. Before, the tool dropped the flag and did not ask for conflict resolution. The Python SDK's `SearchResult` now keeps `is_superseded` and `superseded_by`.
- **`min_score` now filters irrelevant results** (ADR 0033): search results include `similarity`, the cosine similarity to the query, and the Python, JS and Go SDKs apply `min_score` to it. Before, `min_score` filtered the rank-based fused score, which is above 0.4 for any of the top 16 candidates however unrelated.
- **Sentiment and negation words match whole words only** (ADR 0033): "badge" no longer counts as "bad", nor "likely" or "dislike" as "like", which had marked unrelated memories as contradicting.
- **Far fewer false contradictions in search**: the negation and sentiment rules now need the two statements to make the same claim (most content words shared), so ordinary chat messages that happen to share a word and contain "not" no longer demote each other (15 → 1 of 153 message pairs on one LongMemEval question). "Never use npm" still replaces "we use npm".
- **Fewer stale answers and duplicates in search**: contradiction detection now matches "X is Y" with "X: Y", understands "X moved/switched [from A] to B" (only against a where/when value of the same kind, so "Ana moved to the Berlin office" leaves "Ana is in the design team" alone), treats invoice/order/ticket numbers as identifiers rather than changed quantities, and marks near-duplicate restatements as superseded (except for counting questions). The save-time linker (`GRAPH_WRITE_EDGES`, still off by default) also finds candidates by shared words, not only entity tags, and links duplicates of non-episodic memories. On the new evolution benchmark (`TestEvolutionBench`): unresolved updates 4/9 → 0/9, duplicates left 2/2 → 0/2, false updates 0/7.
- **Memory evolution can be re-run safely**: `Evolve` (`POST /mee/evolve`, the `mee_evolve` tool) consolidates each episodic memory once, so repeated runs no longer add duplicate summaries of the same memories. One run folds in at most the 50 newest unconsolidated episodes and compares at most the 300 newest facts for contradictions, so its cost no longer grows with the agent's whole history.

### Changed
- **Deleting a memory archives it** (ADR 0032): `DELETE /memory/{id}` and the `delete_memory` tool move it out of search and listings, and `POST /memory/restore/{id}` brings it back. `?purge=true` removes it for good, together with the content kept in its history.

### Added
- **Agents can correct their memories** (ADR 0032): `PUT /memory/{id}` and the `update_memory` MCP tool save a corrected version and archive the old one, with the reason in both histories; `delete_memory` takes a `reason`. The Python, JS and Go SDKs add `update_memory`/`updateMemory`/`UpdateMemory`, plus restore and history.
- **Memory history and provenance** (ADR 0032): `GET /memory/history/{id}` lists every change to a memory (who, from where, content before and after, why). Memories record their `source` (`mcp`, `dashboard`, `api`, `import:pdf`…) and `author_type`; the MCP server identifies itself with `X-Memro-Source: mcp`, and batch writes are audited per memory.
- **Claude Code plugin** (`integrations/claude-code`, marketplace `memrohq/memro`): the Memro MCP server, with the API key asked at install and kept in the keychain, plus a SessionStart hook that recalls the project's memories and adds the Memro note at the start of every session.

### Added
- **memro-cli `doctor`**: for each tool, the Memro config it uses (project over global), where its key comes from, whether the server accepts it and lists its tools, and whether the tool has the Memro note. Exits 1 when a tool needs attention.
- **memro-cli `--env-key`**: Claude Code and Codex read the key from `$MEMRO_API_KEY` instead of storing it, so project config files can be committed.
- **memro-cli Cursor rule**: project setup adds `.cursor/rules/memro.mdc` (always applied).

### Added
- **memro-cli and GitHub Copilot**: `connect` adds the Memro note for VS Code's Copilot Chat (`~/.copilot/instructions/memro.instructions.md`, or `.github/instructions/memro.instructions.md` with `--project`), so Copilot recalls and remembers without being asked.

### Fixed
- **memro-cli and Codex project setups**: Codex reads a project's `.codex/config.toml` only in folders you've trusted in Codex. `doctor` now reports an untrusted folder (and that Codex falls back to the global config), and `connect --project` says to trust the folder.

### Changed
- Package author and the contact addresses in the docs are now subal@memro.co.

Packages: `memro-cli` 0.1.8, `memro` 0.2.1, `memro-mcp` 0.2.2, `@memro/sdk` 0.2.1.

## [v0.1.1] - 2026-11-14

Organisations and per-customer tenant keys, a faster 2D memory graph, batch
ingest, better handling of facts that change, and multi-tool coordination.
The first tagged release: Docker images, Go module tags and the GitHub
release are now produced from the tag.

Packages: `memro` 0.2.0, `memro-mcp` 0.2.1, `@memro/sdk` 0.2.0, `memro-cli`
0.1.6, Go SDK `sdk/go/v0.1.1`.

### Added
- **Organisations**: organisation accounts with verified work-email domains, join requests, plans, trials, limits, usage per member, account suspension and a staff console (ADRs 0026–0030). [#50](https://github.com/memrohq/memro/pull/50), [#51](https://github.com/memrohq/memro/pull/51)
- **Tenant keys**: one server key per business customer, with each of their end users isolated. The JS SDK can name and delete an end user. [#49](https://github.com/memrohq/memro/pull/49)
- **Batch ingest**: `POST /memories/batch` saves up to 500 memories in one transaction; `remember_batch` / `rememberBatch` / `RememberBatch` in the SDKs. [#44](https://github.com/memrohq/memro/pull/44)
- **Memory graph**: `GET /memory/graph` and a dashboard graph of memories and the people, companies and conversations linking them, now 2D WebGL with search, clusters and full screen, cached per agent. [#46](https://github.com/memrohq/memro/pull/46), [#47](https://github.com/memrohq/memro/pull/47), [#51](https://github.com/memrohq/memro/pull/51)
- **Coordination**: server-side leases, intents and handoffs so several AI tools on one account don't edit the same files (`claim_task`, `pre_action_check`, `handoff_task`, …); folder claims cover their files. [#35](https://github.com/memrohq/memro/pull/35), [#39](https://github.com/memrohq/memro/pull/39)
- **Self-hosting**: a dashboard image and `docker-compose.release.yml` for running prebuilt images without cloning. [#30](https://github.com/memrohq/memro/pull/30)
- **Benchmarks**: reproducible LongMemEval results with costs, and a 100-question measurement subset with a CI gate. [#27](https://github.com/memrohq/memro/pull/27), [#37](https://github.com/memrohq/memro/pull/37)

### Changed
- **Changing facts**: search recognises when a newer memory supersedes an older one and resolves contradictions by intent and time. [#45](https://github.com/memrohq/memro/pull/45)
- **Search**: keyword search matches parts of email addresses and domains; aggregate questions draw results from more conversations. [#42](https://github.com/memrohq/memro/pull/42), [#51](https://github.com/memrohq/memro/pull/51)
- **Auth (breaking for old clients)**: legacy v1 request signatures are disabled by default; replay protection and metrics added. [#33](https://github.com/memrohq/memro/pull/33)
- The sign-in code email was redesigned, and app.memro.co has a clear sign-in title. [#31](https://github.com/memrohq/memro/pull/31), [#48](https://github.com/memrohq/memro/pull/48)

### Fixed
- Migrations are serialised with an advisory lock, so several server replicas can start at once. [#36](https://github.com/memrohq/memro/pull/36)
- Signature hex is normalised for the replay cache and must be 128 hex characters. [#32](https://github.com/memrohq/memro/pull/32)

### Security
- `/metrics` and `/stats/cache` require a token. [#29](https://github.com/memrohq/memro/pull/29)
- Device approval verification and smaller hardening items. [#34](https://github.com/memrohq/memro/pull/34)

### Upgrading
- Self-hosted servers run migrations 0033–0038 on start. 0034 builds a GIN index on `memories` without `CONCURRENTLY`, which blocks writes while it builds: back up first and upgrade in a quiet window if the table is large.

## [v0.1.0] - 2026-10-22

### Initial Source-Available Release

Memro is persistent, verifiable memory infrastructure for AI agents. This release establishes the core server engine, official client SDKs (Python, JavaScript/TypeScript, Go), Model Context Protocol (MCP) server, and one-command CLI setup.

#### What Works

- **Core Server Engine (`server/`)**:
  - High-performance Go memory engine running on PostgreSQL with `pgvector`.
  - Hybrid search retrieval combining vector similarity with Reciprocal Rank Fusion (RRF) and tsvector full-text search.
  - Cryptographic sovereign identity: agents register Ed25519 public keys locally solved with proof-of-work (`/identity/pow`); private keys never leave the host.
  - Signed request authentication (v2 Ed25519 signatures) alongside standard Bearer API tokens (`memro_sk_...`).
  - Memory types: semantic, episodic, procedural, and profile memories with metadata scoping.
  - File and document ingestion (PDF, Word, text, images).
  - Health check endpoint at `/health` and Prometheus metrics at `/metrics` (authenticated).

- **Official SDKs**:
  - **Python SDK (`sdk/python`, PyPI: `memro`)**:
    - Support for Python 3.8+ with Ed25519 crypto (`pynacl`), `requests`, and `pydantic`.
    - LangChain memory integration (`memro[langchain]`).
  - **JavaScript / TypeScript SDK (`sdk/js`, npm: `@memro/sdk`)**:
    - Zero external runtime dependencies beyond `tweetnacl` and `@noble/hashes`.
    - Dual ESM and CommonJS exports with full TypeScript definitions for Node 18+, Deno, Bun.
  - **Go SDK (`sdk/go`, `github.com/memrohq/memro/sdk/go`)**:
    - Zero external dependencies outside the Go standard library.
    - Context-aware methods, retry logic with exponential backoff and `Retry-After` header handling.

- **Model Context Protocol Server (`mcp/`, PyPI: `memro-mcp`)**:
  - Standard stdio transport for local AI development tools.
  - Starlette/uvicorn HTTP SSE transport for cloud/remote agent environments.
  - Standard MCP tools: `remember`, `recall`, `get_recent_memories`, `delete_memory`, `export_memories`.

- **Developer CLI (`cli/`, npm: `memro-cli`)**:
  - One-command setup: `npx memro-cli connect`.
  - Automated MCP tool configuration and instruction guidance injection for:
    - Claude Code (`~/.claude.json` / `./.mcp.json` and `CLAUDE.md`)
    - Cursor (`~/.cursor/mcp.json` / `./.cursor/mcp.json`)
    - OpenAI Codex (`~/.codex/config.toml` and `AGENTS.md`)
    - VS Code, Antigravity, OpenCode, Gemini CLI, and Windsurf.

- **Deployment**:
  - Single-command self-hosting via root `docker compose up -d`.
  - Automated multi-arch Docker image packaging (`ghcr.io/memrohq/memro`) signed via Sigstore cosign.

#### Known Limitations

- **Temporal Reasoning & Memory Graph Evolution**:
  - Temporal reasoning queries and automated memory graph evolution are under active development and require tuning for domain-specific knowledge graphs.
- **Licensing**:
  - Distributed under the [PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0) license (source available). Free for non-commercial personal, academic, and open research use. Commercial production use requires a managed Memro Cloud subscription or a commercial license agreement.
- **Local Embedded Models**:
  - The default self-hosted Docker configuration connects to embedding APIs or local proxy embedding services; local ONNX runtime embeddings are planned for a subsequent minor release.

[v0.1.0]: https://github.com/memrohq/memro/releases/tag/v0.1.0
