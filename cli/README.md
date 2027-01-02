# memro-cli

Rules your AI coding agents follow, and [Memro](https://memro.co) memory, with one command.

> ★ If Memro helps your agents, [star it on GitHub](https://github.com/memrohq/memro). Stars are how developers like you find us, and how we find the people we build with.

## Save your first project decision

```sh
npx memro-cli@latest connect
```

Choose where to store memories and which tools to connect. Restart your
configured tool. In Codex, approve Memro once in `/hooks` to enable
coordination. Setup checks the configuration without saving a sample.

Open your project and paste this into your agent.

> Ask me how to run tests in this project. Save my answer in Memro for this project, then recall it and show me what you found.

Give it the actual test command, leaving out any credentials. In a fresh
conversation in the same project, ask “Using Memro, how do I run the tests?”
Check that it returns the command you gave it. If the tool cannot find Memro,
run `npx memro-cli@latest doctor` and check the configured client.

For a separate offline walkthrough, `npx --yes memro-cli@latest quickstart`
configures Codex or Claude Code across projects and tests a sample in a
temporary workspace. It removes that workspace afterward. Append `codex` or
`claude` to skip the picker.

## Run locally without an account

On first use, run `npx memro-cli@latest connect`, choose **Quick start on this
computer**, then confirm the tools. This enables local keyword search and
coordination across projects without an account or a model download.
For a custom scope, search model or storage provider, choose **Only on this
computer** instead. With the CLI installed, `memro offline --yes` sets up
detected tools without prompts.

The setup summary shows your saved search choice. Reconnecting keeps that
choice. If you selected OpenAI or Voyage AI, existing notes, new notes and
searches may go to that provider for embeddings. Run
`npx memro-cli embeddings use keywords` to switch to local keyword search.
Check the selection and index coverage with `npx memro-cli embeddings status`.

Setup checks the saved tool configuration and installed hooks without
creating sample memories. Restart your tools to load Memro. To try an
isolated example separately, run `npx memro-cli demo` for memory and file
coordination or `npx memro-cli tour` for a guided handoff.

To install with no network at all, copy the repository's `cli/` folder
to a computer with Node.js 18 or newer. From the folder containing `cli/`, run

```bash
node cli/bin/memro.js offline --yes
node cli/bin/memro.js remember "This project uses pnpm"
node cli/bin/memro.js recall pnpm
```

Restart your agent to load the local MCP server. Use `--client codex,claude-code`
instead of `--yes` to choose specific tools. No npm install, database setup or
Memro account is required. Memro keeps this memory on this computer. Your
agent may still send its context to its own model provider. Existing account
connections are preserved and must be disconnected before switching modes.

New offline clients with file coordination hooks default to **Lite**.
Agents get `recall` and `remember`. Hooks coordinate file edits. In Codex,
approve them once with `/hooks`. Clients without file hooks keep manual
coordination tools. Reconnecting preserves the existing offline profile.
To switch an existing Codex installation, run
`memro offline --client codex --tools lite` and restart Codex.
Use `--tools developer` to restore the three manual coordination tools.

Offline recall looks in the current project and global memory. Outside a
project it searches global memory only. For questions like “Which folder
has yesterday’s video exports?”, matching notes with paths and notes saved
on that local calendar day get a ranking boost. Check that a path still
exists before relying on it.

### Update an existing installation

Interactive commands such as `status`, `doctor` and `task list` check npm at most
once a day and print a short notice when a newer stable release is available.
Offline and local-stack sessions, CI and non-interactive output skip the check.
Set `MEMRO_NO_UPDATE_CHECK=1` to disable it.

- With npx, run `npx memro-cli@latest doctor` on each computer. This runs the
  latest CLI and refreshes older hooks when automatic hook updates are enabled.
- With a global installation, run `memro update --check` to check now, then
  `memro update` to install the release. Restart tools whose hooks changed.

### Count tasks

Run `npx memro-cli@latest task list --repo memro --count` with your repository
name to see totals by state, including completed tasks. Omit `--repo memro`
for all repositories or `--count` to include task details. This counts Memro
tasks separately from GitHub issues.

### Receive messages in a regular terminal

With a connected account, start a session in a Git repository from PowerShell,
Command Prompt or a macOS or Linux shell. Use `claude` in place of `codex` for
Claude Code.

```sh
npx memro-cli@latest run codex "Review the current changes" --here --listen
```

Keep this terminal open. After the task finishes, a message to the printed
session ID can start another turn. Ctrl+C ends the listener. A plain shell
opened separately does not give Memro permission to type into it.

To wait up to 30 seconds for the receiving client to pick up a message, run
`memro send <session-id> "Please review the changes" --wait 30`. The supported
range is 1 to 120 seconds. A receipt confirms client pickup only. A person
may still need to review or approve the work. If pickup is unconfirmed, the
command exits with status 2. An older client or server may deliver the message
without returning a receipt. Check with the recipient before resending. Without
`--wait`, the sender returns immediately after queuing and attempting a wake.

The Node offline coordinator keeps its inbox in memory. A coordinator restart
clears pending messages and pickup receipts. While it is running, repeating an
identical tracked message from the same agent to the same inbox within ten
minutes reuses its unexpired message ID and any pickup receipt. Messages
from a person remain separate, even when the text is identical.

For other tools, this source build supports a trusted local JavaScript adapter.
Run `memro listen --adapter ./adapter.mjs` with an adapter you have reviewed.
The module runs with your user privileges. Export an async function named
`onMessage({ id, session, from, text }, { signal })`. Forward the text as
untrusted data through the tool's API. Never evaluate the text as shell code,
use a sender label as proof of identity, or treat a message as an approval.

The listener registers a fresh session with the configured local or hosted
coordinator. Send to the printed ID with `memro send <session-id> "Review the diff"`.
Memro waits for each handler to finish before handing it the next message.
A handler error stops the listener to avoid retrying a partially completed action.
Deduplication lasts for that session. Restarting creates a new inbox.

### Inspect local activity

Run `memro board` in a second terminal. Offline, this works with Node alone
or with `memro-blood board` against the running standalone coordinator.
Piping either command prints the agent snapshot once. Set `NO_COLOR` to
turn off highlighting.

- **Agents** shows who is waiting first. Press `r`, type the exact held
  path, press Enter and confirm with `y` to free a stuck file. A replacement
  lease is safe even when the same agent takes the path again.
- **Feed** starts with active holds and statuses, then keeps the last 200
  changes this terminal observed. Messages show the participants only.
- **Chat** shows queued messages involving your session. Type `@`, part of a
  name and Tab to complete it. Send with Enter, for example
  `@codex:abc --urgent pause the checkout edit`. Set `MEMRO_SESSION` to use
  an agent identity. Closing the board leaves the inbox unread.

Tab switches views. Use the arrows to scroll, `/` to filter, Esc to cancel
or clear a filter, and `q` to quit. Node listens for local runtime events.
Both clients also reconcile the active snapshot about once a second for
file and inbox changes. Brief changes between snapshots can be missed.
The account board retains its live stream and task controls.

From a project in offline mode, run `memro board --web --open` to launch
the local dashboard. Use `memro board --web` for a private link without
opening the browser. Standalone Blood prints the link. No account or
second server is needed. The browser contacts only the local coordinator.

- **Graph** shows up to 50 recent or matching notes. Select a node to see
  its sources, recorded relationships and source lines. Use arrow keys
  to pan, + and - to zoom, and Escape to clear a selection. Project and
  global names stay separate. Outside a project only global notes appear.
- **Memories** shows normalized matching terms, source IDs and similarity.
  Similarity measures retrieval relevance, not the truth of the note.
- **Timeline** sorts results by saved date. Pick a date to see what applied
  then. **Context** previews the optional local MCP selection policy.
- Expand **Agents and file claims** for the current machine. Refresh for
  a new snapshot. A recorded assignment never creates a live claim.

**End session** closes that link. `memro board --web --stop` revokes all
links for the current project without stopping the coordinator. Open pages
check their ticket every 15 seconds while active. Older links cannot
fetch further data. A fresh command can issue a new link.

The read-only link expires in 15 minutes or when the coordinator restarts.
Keep it private. The page clears the fragment from the address bar and makes
requests only to the loopback coordinator. Reloading needs a fresh link.
Older coordinators need an update before they support the board.

Use `memro board --why` for session, machine and expiration details in the
terminal. Try `memro recall --why --sources --token-budget 300 checkout` for
scope, source, available match details and the number omitted from the top
ten. The estimate uses four bytes per token of result JSON. It counts full
rows, including attribution. Edit warnings cite the project rule line.

In an empty Git repository without an origin, the offline CLI and the
local server CLI use the ID in `.memro/project`. The first use creates
it, even before the first commit. Keep this file when moving the project.
If the marker cannot be written, Memro uses a local identifier based on
the checkout and its Git metadata. Older notes saved without any project
remain global because they contain no reliable record of their original
repo. Save a project-specific copy from inside its repository if needed.

### Inspect connections in recall

Run `memro recall --graph Checkout` to show relationships and source lines
in the returned notes. With `memro board --web`, open **Graph**. Select a name to filter its links within that project or
global scope. Open the source to check the wording.

For example, save these as separate lines in a note.

```text
Claude Code implemented Checkout.
Checkout depends on src/billing.ts.
Checkout tested by tests/checkout.ts.
```

The parser accepts a single explicit statement per line with a simple name,
path or issue number at each end. It recognizes uses, depends on, implements,
implemented by, implemented, replaces, contradicts, decided by, decided to use,
assigned to, tested by and affects. It skips fenced notes and ambiguous prose.
Historical queries show the source notes without current links in the terminal.
It examines the first 64 lines and returns at most eight links per note.
These are recorded statements. Check the live board for current ownership.
No extra model or database is required. Normal ranking and hook behavior stay
unchanged.

### Let a connected agent record a relationship

The full offline MCP `remember` tool accepts an optional `relationship`
along with a one-line source. The agent already working on the task can
supply both in a single save without calling a separate extractor.

```json
{
  "content": "Source: src/checkout.ts:42 at abc123",
  "relationship": "Checkout depends on billing.ts."
}
```

Use a verified file reference or dated user decision after checking recall.
Keep one fact per call. Leave out private material and guesses. Memro stores
two lines under one memory ID. It checks syntax and keeps the saving agent
label, but cannot prove a source citation is truthful. An assertion cannot
change a claim, resolve a contradiction or replace an older decision via
this field. Lite clients retain the original schema. The coding agent decides
whether to use the field and its usual inference and privacy settings apply.

### Sources and history

To check where an answer came from, run `memro recall --sources "topic"`.
Add `--ids` to see memory IDs alongside the available writer and session
labels. For team results, the server may also return the author. A writer
label alone does not verify a fact. The CLI shows evidence such as passing
tests only when the server supplies it. Local notes are marked unverified.
When a save identifies an agent session, CLI and MCP use the same conversation
ID. A manual save without a session leaves that ID unset. If present, the
effective start is inclusive and the end exclusive. These dates describe when
the fact applies, independently of when it was saved. Ordinary recall stays compact.

To correct a fact, run `memro recall --ids "topic"` or copy the ID from
the local MCP result. Run `memro remember "Replaces <id>: corrected fact"`
in the original project. Use the full UUID without angle brackets and
replace the sample text with the corrected fact. Offline search
hides the original only within the same project and keeps it on disk.
Ordinary text similarities never establish a correction.

To see a decision before a correction, try
`memro recall "invoice rounding as of 2024-02-29"`. Offline recall uses
the end of that UTC day. A correction saved on March 1 leaves the February
answer intact. For a snapshot without a topic, ask
`memro recall "What was true on 2024-02-29?"` to see the latest effective
facts first. Use one calendar date in YYYY-MM-DD form.

For a previous choice without a date, ask
`memro recall "What did we use before for invoice rounding?"`.
The local Node and Blood coordinators look for expired or explicitly
replaced decisions. A new note about the same subject alone is insufficient.
Duplicate merges, future plans and cancellations are excluded.

Lite returns up to three distinct results by default. If you see `more: true`,
increase `limit` to see more matches. Each result retains its full text,
ID and timestamp. In the developer profile, pass `token_budget` to the local MCP `recall`
tool, for example `{"query":"invoice","token_budget":500}`. Memro estimates
four UTF-8 bytes per token, including JSON and attribution. It skips duplicate
and oversized results and returns whole facts in rank order. If you see
`budget_exceeded: true`, increase the budget or omit it to see longer notes.
An explicit `limit` bounds the candidates searched before packing.

From the repository's `cli/` directory, run `uv run bench/local-context.py`
to time a fresh offline Codex setup in a temporary directory and count compact
tool definitions and installed guidance using `o200k_base`. Timing excludes
package installation, human input, client restart and hook approval.
Supply a previous CLI package directory as an optional argument
for a comparison. Client formatting and recalled content add tokens separately.

Run `node bench/local-artifacts.mjs` to measure the rank of the intended
note for 12 synthetic keyword queries. Pass a previous `src/local-search.js`
file to compare both versions on the same notes. This small example covers
folder and date questions, plus ordinary keyword and path lookups. It does
not measure semantic recall or overall accuracy.

If another user already runs a coordinator on port 47817, set the environment
variable `MEMRO_LOCAL_PORT` to a free port before your first save. Memro
remembers that port for subsequent sessions.

### Android terminals

In Termux, update the installed packages before installing Node.js and Git.

```sh
pkg update && pkg upgrade
pkg install nodejs-lts git
npx memro-cli@latest connect --offline --yes
npx memro-cli status
```

In Acode's Alpine terminal, start with Node.js and Git installed and run
the same two `npx` commands. The [Android test](https://github.com/memrohq/memro/issues/447)
ran Claude Code in Acode. Its native binary didn't start in Termux.
You can still use `npx memro-cli remember` and `npx memro-cli recall` there.

Run `npx memro-cli doctor` to check the setup. With memory enabled, look for
`local stdio` and restart the agent to load its memory tools. A fresh
`--no-memory` setup registers coordination hooks alone.

Offline mode keeps the phone separate from your computer. To share a board,
connect both to the same account or team. Each machine has its own checkout,
so overlapping changes can trigger a warning without blocking the edit.

### Search by meaning on one computer

Offline mode requires Node.js 22.13 or newer with built-in `node:sqlite`.
Older runtimes ask you to update before setup. Account mode supports Node.js
18 or newer. If you connect an account on an older runtime, your offline notes
stay on disk. Update Node and run `memro connect` again to transfer them.

Run `memro connect` and choose local memory. The recommended search option
uses BGE small English, 8-bit. Choose **Keywords only** to avoid downloading
a model. Both options use the same SQLite database.

Light verifies each model, tokenizer and WebAssembly file against a pinned
SHA-256 digest before use. The default download totals 45.5 MB from Hugging
Face and jsDelivr. After setup it works offline without Docker, a database
service or native packages. The current project and global memories compete
for results. Full keyword matches rank first. File hooks always use keywords
so they never wait for inference.

Check the saved search setting and index progress with `memro embeddings status`.
It reads local files without contacting a provider or starting the coordinator.
Run `memro embeddings rebuild` to regenerate vectors for the installed Light
model or local Ollama. The command runs in the foreground and shows progress.
It makes no downloads and refuses cloud providers. It needs temporary space
for a second set of vectors. The previous index stays usable until the rebuild
commits. If interrupted, rerun the command. Notes saved during the rebuild
follow normal background indexing, and exported notes stay out of the rebuild.

Use `memro embeddings use keywords` to stop using embeddings without removing
notes, vectors or model files. A running Light coordinator watches for this
change. Requests already in flight may finish.

To switch back, run `memro embeddings use local --model bge-small-en-v1.5`.
The CLI asks before downloading. Use `--yes` for unattended setup. Existing
and new notes are indexed in the background. Keyword search remains usable
while the model loads or when a search times out. Each model and revision
keeps its own vectors, including when dimensions match.

Offline memories can contain up to 10,000 Unicode characters. Split longer
entries before saving. If a save cannot be confirmed, check `memro recall`
before retrying so you don't save a duplicate.

On first use, Memro imports `local-memory.json` into `~/.memro/local-memory.sqlite`
in a single transaction. It verifies the count before committing, then renames
the original to `local-memory.json.migrated` (with a digest suffix if needed).
If the history is unreadable, setup stops and keeps the source in place.
Back up the SQLite file with the coordinator stopped. Models
under `~/.memro/models` can be downloaded again by repeating setup.

Ollama appears when a supported local embedding model is installed. Explicitly
selecting OpenAI or Voyage sends existing notes, new notes and queries to that
provider and may incur charges. The coordinator needs the corresponding
environment variable. Light does not write the key to its search settings.

### Offline file handoffs

When several agents leave notes on one file, the next fresh claim gets
the oldest pending note from a different session. Notes survive a restart.
The edit hook confirms receipt at the end of the turn. With the local MCP
tools, pass the returned `lease_id` and `handoff_id` to `release_task` with
the same resource to acknowledge the note. An interruption can cause
a note to appear again.

Each resource holds up to 64 pending notes. A full queue rejects a new
handoff unless the same operation acknowledges a note to make room.
Old notes expire after 30 days by default. To change this, set
`handoff_retention_days` to an integer from 1 to 36500 in
`~/.memro/local.json` and restart the coordinator when agents are idle.
The next coordination activity removes expired notes. `memro local status`
and `memro board` show the most recent cleanup date, the number removed
and the running total. Older notes without a timestamp start their
retention period at upgrade.

### When the local coordinator is busy

If Memro says a request was **not accepted**, the coordinator declined it
before execution. Wait at least one second before trying again.

If Memro **cannot confirm** a change, it may have completed after the
connection closed. Check `memro recall` before repeating a save. If you
provided an MCP `save_id`, reuse that ID with the identical note on retry.
Check the current holder and lease before releasing a file or sending a
handoff again. The edit hook pauses the edit when the local coordinator
cannot confirm the claim.

### Preview the single-user Docker server

Use this for the Go API, local PostgreSQL and a persistent task board.
With Docker Compose v2 running and the CLI installed, start a fresh server
using the pinned Memro 0.1.15 image for amd64 and arm64.

```sh
memro local up --client codex,claude-code --embeddings local
memro local status
memro remember "Use pnpm for this project"
memro recall pnpm
memro agents
memro local down
```

To use a custom build with `memro-api local-init`, set `MEMRO_LOCAL_IMAGE`
before the first start. Subsequent starts reuse the saved image.

The first start may download images. The server listens on a loopback port and
keeps its database and files in named Docker
volumes. Starting again reuses the same identity and data. Back up the
volumes and your Memro credentials together. Keep the local keychain entry
if one was created.

Choose a search option at first startup with `--embeddings`. Interactive
setup asks once. With no prompt and no flag, Memro looks for a supported
embedding model installed in Ollama, then falls back to keyword search.

| Option | What happens |
| --- | --- |
| `keywords` | PostgreSQL text search, no embedding model or external API |
| `local` | Downloads a checksum-verified [BGE small English Q8 model](https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf) (36.8 MB) and a pinned [llama.cpp](https://github.com/ggml-org/llama.cpp) CPU container. The model has no published port. |
| `ollama` | Uses a supported installed local model via the Docker host bridge. Ollama must be reachable from Docker. |
| `openai` or `voyage` | Sends memory and query text to the chosen provider and may incur charges. Set `OPENAI_API_KEY` or `VOYAGE_API_KEY` respectively at startup. Docker administrators can inspect the container environment. |

A key in the environment never selects a cloud provider automatically.
If the model is unavailable, saves and keyword search continue. Run
`memro local up` again to retry the saved choice. The indexer backfills
missing vectors. Ollama restarts reuse the saved model even if the installed
model list changes order. Switching an existing installation to another model
is unsupported in this preview.

Run `memro embeddings status` while connected to the Docker server, or
`memro local status` to include coordinator details. Both show the configured
model, where text is processed, and how many memories have a matching vector.
Run again to check backfill progress. The count uses a read-only query inside
the local database container, scoped to your local identity. It sends no
test query to an embedding provider. A stopped model can still have full
coverage on disk. If the database is busy or a custom image uses an unknown
model, the command reports that coverage is unavailable.

Setup refuses to replace an existing connection. To try it separately,
set `MEMRO_HOME` to an empty private directory for all of these commands,
and unset `MEMRO_API_KEY` and `MEMRO_API_URL`.

Choose tools interactively or use `--client`. The installed MCP server reads
the local credential when a tool runs. Agent configuration contains no API
key. Restart configured tools after setup. Existing remote entries and offline
journals stay unchanged. When using a custom `MEMRO_HOME`, launch your tools
with that same environment. Without a terminal, omit `--client` and `--yes`
to start the CLI server alone.

For a local handoff, use the session IDs from `memro agents`. A worker
can pick up an assignment after a server restart, and the assigning agent
receives the completion note through its hooks. For tasks dispatched with
`--review agent`, the assigning agent can request changes. Its inbox confirms
when the worker resumes the correction and when a person approves the result.
Resuming work does not grant approval. The reviewer's note goes to the worker.
The worker's session recovers feedback for each visible correction after compaction.
If review history stays unavailable after a retry, the recovery note marks
the review status unknown. Check the task before continuing. The local API
key cannot grant human approval.

Recovery labels files by checkout when several worktrees have unfinished
edits. Without a task ID, Memro checks the live Git branch for working
memory. From a parent directory it uses a single active child checkout
and skips the lookup if several are active. Detached HEAD has no branch
record.

If `memro task done` reports that saving decisions was not confirmed, the
task has already finished. Run `memro task retry-decisions <id>` from the
same repository and account before the working memory expires. The server
keeps previously saved decisions in their original projects, even if you
retry elsewhere. New decisions use the current project. The retry does
not send a second task completion notice.

To test from the repository root with `MEMRO_LOCAL_IMAGE` set, run
`node cli/e2e/local-stack.mjs`. It uses a temporary home, a separate
Compose project and keyword search. It simulates worker transitions and
checks the installed hooks and MCP tools without calling a model.

## Reserve an offline migration number

With an updated offline coordinator running, use a distinct session ID per agent. From the repository root run

```sh
memro migration claim server/migrations --from alice --minutes 30
```

For a standalone Blood installation, run `memro-blood migration claim server/migrations --from alice --minutes 30`. Use the same binary for renew, release and merge. The native client reads Git worktree metadata directly and needs neither Git nor Node on PATH.

The JSON receipt includes the numeric `number`, padded `prefix`, `lease_id` and `expires_at`. Use the returned prefix in your filename. The coordinator starts above the largest leading decimal number in that directory and skips live or permanently consumed numbers. To reserve a specific pending number, use `memro migration claim server/migrations 0102 --from alice`. A competing exact claim returns `granted: false` and exits 2. A retry of automatic allocation recovers your outstanding grant. Check the receipt before writing a file.

Use the number and lease ID from the receipt. Renew before expiry. Release abandoned work only after removing or renumbering the unmerged migration. After the migration lands, mark its number permanently consumed.

```sh
memro migration renew server/migrations 0102 LEASE_ID --from alice
memro migration release server/migrations 0102 LEASE_ID --from alice
# Or, instead of releasing, record a migration that already landed
memro migration merge server/migrations 0102 LEASE_ID --from alice
```

The merge command only records the number. It never runs Git or applies SQL. Grants default to 15 minutes and last up to 120 minutes. A stale or foreign lease ID cannot finish a replacement. Both commands accept `MEMRO_SESSION`. The Node CLI also detects supported agent sessions.

Reservations are scoped to the offline profile, repository and directory. Linked worktrees share a stream. Independent clones have separate streams. Both offline engines use `local-migrations.json` under the profile’s state directory. Existing files, manual reservations outside the directory and agents on other machines still need review before landing. Use this command consistently across sessions. Ordinary file claims, generic resource claims and cloud coordination do not allocate migration numbers.

## Preview a pull request queue

From a connected Memro account with GitHub CLI access, run

```sh
memro board --queue acme/shop --target main
memro task queue --repo acme/shop --target main
memro task queue --repo acme/shop --target main --check
memro task queue --repo acme/shop --target main --replay ../shop-review
```

The board shows a one-time snapshot of the proposed test order and the
PRs needing review. It marks drafts, incomplete file lists, shared files
and contract dependencies. It never initiates a replay or starts tests.
The ordinary `memro board` stays live.

The JSON report from `task queue` orders open PRs by their GitHub bases and linked task
dependencies. Among eligible PRs it prefers a changed contract before a
caller, then related files, then older PRs. The target defaults to `main`.
The queue reads its tip directly from the branch because a PR can still
report the base from an earlier update.
For tasks created with a short repository name, add `--task-repo shop`.
Only exact PR links for the requested GitHub repository contribute tasks.
Live file and symbol hints depend on what agents share. Missing reports
or incomplete file lists leave overlap unknown.

Read `after` for prerequisites, `overlaps` for earlier changes to retest
and `review` for unresolved dependencies, cycles or other target branches.
This is a proposed test order. Drafts can appear in it. Approval, required
checks and the final landing decision stay separate.

With Git 2.38 or newer, `--check` uses commits already available in the
current clone. It combines each clean result with the next PR in a temporary
Git repository. A conflict lists paths and pauses dependent PRs. Later
independent checks exclude that change. Missing commits require a refresh
of your clone. No checkout, tests, push, branch rewrite or merge is performed
in your repository. The rehearsal uses Git merge semantics, so a rebase or
squash can give different results. Recheck after a branch moves.

For a commit-by-commit review, use `--replay` with a new private directory
outside the checkout. This needs Git with `merge-tree --merge-base`. A
temporary Git repository replays each linear PR range onto the cumulative
result, preserving authors and commit messages. Stacked children must still
contain their base tip. A changed parent or non-linear range needs review.

Read `queue.json` for the original and replayed commit IDs. If any PR
replayed, `queue.bundle` contains the cumulative commits under
`refs/heads/memro/queue/<number>` and requires the original target tip.
Use `git bundle verify ../shop-review/queue.bundle` in the source clone.
These review artifacts can contain private code. Keep them local.

Only disjoint additions to the literal `HOOK_MODULES` list in
`cli/src/clients.js` can be combined automatically. Other conflicts
leave `<number>-queue.diff` and `<number>-incoming.diff` for comparison
against the same original parent. A stopped PR contributes no commits,
even if an earlier commit in it replayed cleanly.

### Refresh the queue after a parent PR lands

If PR 42 landed on `main`, fetch the updated target and retain the original
parent and child commits locally. Give replay the merged PR number.

```sh
memro task queue --repo acme/shop --target main --after-merge 42 --replay ../shop-after-42
```

The CLI verifies that GitHub reports a same-repository merge into the
selected target and that the target contains the reported merge commit.
It excludes the original parent's commits from replay, even after a
squash or an automatic base change on GitHub. Direct children that still
point to the old parent get a proposed base in the local report, with the
old branch recorded as `retargetFrom`. Grandchildren stay stacked. A moved
parent or a branch reused by another open PR needs review.

This command only refreshes the local bundle. It leaves GitHub bases and
remote branches unchanged. Test the new heads and obtain fresh approval.

### Test the combined result after each PR

Plain replay never runs project code. To run the full landing suite after
each candidate, supply the immutable ID of a trusted, locally installed
Linux Docker image. Its default command must run the suite from `/src`
and exit zero on success. Include all dependencies in the image and keep
credentials out of it. Use a different new output directory for each run.

```sh
image=$(docker image inspect --format '{{.Id}}' shop-land-tests)
memro task queue --repo acme/shop --replay ../shop-tested --verify-image "$image"
```

Memro uses the default local Docker socket with an empty client config.
Each candidate runs as UID 65534 with a read-only checkout, a writable
`/tmp`, no network and no access to the host checkout or Git credentials.
The container has a ten-minute limit, two CPUs and 2 GiB of memory. The
checkout includes tracked files only. Submodules require manual review,
and Git LFS objects are not fetched. Tests that write build artifacts
can copy the source into `/tmp` first.

`queue.json` records the image, tested tree, candidate commit and exit
status. Test output stays out of the report. A failed candidate and its
dependents stay out of the bundle. Independent PRs continue on the last
passing result. Incomplete verification exits nonzero. A local pass
still requires remote checks and approval of the final head and target.
The queue never publishes or grants approval.

## Repository rules

```bash
# No account: keep this repo's rules in .memro/rules.md
npx memro-cli init
npx memro-cli rules        # list them; rules edit <n> <text>, rules delete <n>
```

`init` adds hooks to Claude Code, Codex, Cursor, Gemini CLI and OpenCode. They
save the rules you state in a prompt ("never…", "always…", "from now on…",
"don't use…") to
`.memro/rules.md`, show them to the agent at every prompt, and warn when an
edit or command uses something a "never…" rule names, in backticks or as one
word after "never use" (Claude Code and Codex). Commit the file to share the rules.

For memory and coordination across machines and teammates, connect an account:

```bash
# Global configuration (default)
npx memro-cli@latest connect

# Project-level configuration (current directory)
npx memro-cli@latest connect --project
```

1. Lists the supported tools with the ones on this machine already ticked.
   Use ↑/↓ to move, space to tick, `a` for all, Enter to confirm (Esc cancels
   without signing in).
2. Shows a code and opens the Memro dashboard. Sign in and press **Connect**.
3. Receives a new API key (revocable in the dashboard → API keys) and stores
   it in `~/.memro/credentials.json` (readable only by you). Reuses existing credentials
   by default, or accepts `--key <key>`. For project connections using an environment variable, the tool reads
   the key from its launch environment. A setup flag cannot override that value later.
4. Adds the Memro MCP server to each tool you picked:

| Tool | Global (`--scope user`) | Project (`--project`) |
|---|---|---|
| Claude Code | `claude mcp add --scope user` (or `~/.claude.json`) | `claude mcp add --scope project` (or `./.mcp.json`) |
| Cursor | `~/.cursor/mcp.json` | `./.cursor/mcp.json` |
| Codex | `~/.codex/config.toml` | `./.codex/config.toml` |
| VS Code | User `mcp.json` | `./.vscode/mcp.json` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `./.agents/mcp_config.json` |
| OpenCode | `~/.config/opencode/opencode.json` | `./opencode.json` |
| Gemini CLI | `~/.gemini/settings.json` | `./.gemini/settings.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | — (Windsurf has no per-project MCP config) |
| Claude Desktop | `claude_desktop_config.json` (via `mcp-remote`) | *(Global only)* |

5. Teaches each tool to use Memro without being asked: recall at the start of
   a task, remember preferences, decisions and lasting facts, never store
   secrets. The Memro server sends this guidance to every client on connect;
   a managed note is also added between `<!-- memro:start -->` and `<!-- memro:end -->`:

   | Tool | Global (`--scope user`) | Project (`--project`) |
   |---|---|---|
   | Claude Code | `~/.claude/CLAUDE.md` | `./CLAUDE.md` |
   | Codex | `~/.codex/AGENTS.md` | `./AGENTS.md` |
   | OpenCode | `~/.config/opencode/AGENTS.md` | `./AGENTS.md` |
   | Gemini CLI | `~/.gemini/GEMINI.md` | `./GEMINI.md` |
   | Antigravity | `~/.gemini/config/rules/memro.md` (always on) | `./.agents/rules/memro.md` (always on) |
   | Cursor | — (user rules live in Cursor's settings) | `./.cursor/rules/memro.mdc` (always applied) |
   | VS Code (Copilot) | `~/.copilot/instructions/memro.instructions.md` | `./.github/instructions/memro.instructions.md` |
   | Windsurf | `~/.codeium/windsurf/memories/global_rules.md` | — |

   Untick "Teach these tools…" in the list, or pass `--no-instructions`, to
   skip it. `disconnect` removes the note and leaves the rest of the file.

   In Claude Code, `connect` also pre-approves Memro's `remember` and `recall`
   tools (`permissions.allow` in `~/.claude/settings.json`, or the project's
   `.claude/settings.local.json`), so the first save doesn't stop on a
   permission prompt: unanswered, as in a headless run, it was lost. A tool you
   already allow, deny or set to ask is left as you set it, and `disconnect`
   removes only these two entries.
4. **Claim files before recognized edits.** Claude Code, Codex, Cursor,
   Gemini CLI, OpenCode, Antigravity and VS Code Copilot claim reported
   files. Codex reports paths in `apply_patch` headers. If another session
   is changing that file in the same folder, the hook refuses the edit
   and names the holder. In another worktree or clone the edit
   goes ahead with a warning to expect a merge conflict. Each Claude Code window
   is its own holder, a file is named `<repo>/<path>` so every worktree of a repo
   agrees, and files are held only while the agent works: they are released when
   its turn ends. If Memro can't be reached the edit goes ahead.
   The Memro desktop Agents tab reads session status reported by the hooks.
   Each `agents/<session>` lease now includes versioned structured status next
   to its legacy intent label. It tracks the original task separately from the
   latest tool step, reports results and keeps terminal cards on the board for
   seven days. Status paths, commands and summaries are not synced when
   `share_intents` is disabled. See [ADR 0041](../docs/decisions/0041-agent-status-protocol.md).
   On macOS, Windows and Linux, run `npx memro-cli@latest connect` on each host
   where an agent runs, including each WSL distro or remote host. Reopen the
   coding tool after setup and use `npx memro-cli doctor` there to check for
   missing or disabled reporting hooks. Codex requires trust for new or changed
   hooks in `/hooks`.

   Windsurf Cascade reports lifecycle activity. See the
   [support tables](../docs/support.md) for adapter limits. Reconnect
   existing installations to register new events. An MCP connection by
   itself provides memory. Live agent status requires lifecycle events from the
   coding tool. Clients without a Memro reporting adapter remain available for
   memory.

   **Share agent activity** is off by default. When you turn it on, supported
   hooks send your prompts, progress labels and agent replies to your Memro
   account or selected team. People who can view that activity can read replies
   in agent details for 24 hours. Turning sharing off deletes the shared activity.
   The board keeps its separate short summary (up to 400 characters).

   The hook redacts common credentials before sending a reply. A reply can
   still include sensitive material the agent quoted, such as code or command
   output. Replies over 20,000 Unicode characters end with `…truncated`.
   Offline mode sends no activity. `memro local share off` also disables
   activity uploads from this machine.

   Messages sent in the app are queued; supported hooks show them in
   the agent's next prompt or when its current turn ends. An idle agent may need
   a new prompt before its terminal can receive a queued message.
   ```bash
   npx memro-cli machines                    # reporting hosts and hook versions
   npx memro-cli agents                      # work and results grouped by host
   npx memro-cli conflicts                   # predicted overlaps by session pair and file range
   npx memro-cli send claude-code:1a2b3c4d "please release memro/cli"
   npx memro-cli run claude "fix the login bug"   # a new worktree; its permission prompts go to your phone
   npx memro-cli land                        # in a worktree: land this branch on main, one agent at a time
   ```

   Sign in to the same account on each machine. `machines` shows the hostname,
   OS, most recent board heartbeat, hook build and counts by reported state.
   A machine appears while at least one agent has a current status lease.
   A computer with only a saved login has no lease to list. A missing hook
   version is marked unverified. For an older or different build, run
   `npx memro-cli@latest connect` on that host and review any required hook approvals.

   `agents` groups the last reported task, branch, changed paths, held files,
   PRs, tests and waiting reason by host. Only fields the tool shares appear.
   A heartbeat can reflect coordinator sync while the agent is quiet. The
   CLI never infers an outage or crash from age. A recent local hook can
   supply a labeled state for a file claim missing its board status. This
   local evidence does not count towards the machine list.

   A message is added to the agent's next prompt, or wakes it when the session
   is idle and its workspace adapter verifies the session. Herdr, T3 Code and
   Orca can wake verified sessions. Plain terminals and unverified workspaces
   keep the message in the inbox for the next prompt or stop. One started
   with `memro run … --listen` takes the message as its next turn on any machine. An agent told a file is taken gets the command to ask the
   holder. Shell commands are covered too: a command that writes a file (`>`,
   `tee`, `sed -i`, `rm`, `touch`, `cp`, `mv`, `ln`) claims it first; files a
   script changes (`python`, `node`, `perl` and similar) are claimed after it
   runs, and a script that writes is refused first when it names a file
   another agent in the folder is editing; and `git stash`, `reset --hard`,
   `checkout` and similar are refused while another agent has uncommitted work
   in the folder. `git add` and `git commit` are refused when they'd take files
   another live agent changed and hasn't committed; commit your own by path.
   Declare expected modules with `npx memro-cli plan cli/src server/internal`.
   Plans and `task check` / `task new` can suggest one shared contract check
   when separate files name the same artifact and complementary operations.
   For example, agents changing invoice export and download can have one
   owner verify the filename and contents of the same download. This uses
   existing plan paths and active task titles. It can miss different wording,
   never assigns work, and never blocks an edit or task.
   The local coordinator periodically runs Git merge prediction between live
   branches and after edits; clean merges are silent. A real conflict gives
   both agents file and line guidance, sends one inbox notice per pair per hour,
   and appears on both board cards. Cross-machine prediction shares changed
   line ranges only, never file contents. `memro land` queues one branch at a
   time, respects a stacked PR's base, and tells affected live agents to rebase
   and rerun tests. Git writes in another live agent's worktree are denied;
   after human approval where the tool supports a native permission prompt. On tools without hook-driven approval, Codex included, the write stays denied until the human launches an approved retry with `MEMRO_ALLOW_OWNED_WORKTREE_GIT_WRITE=1`; this override is never shown to the agent.
   A same-folder WIP refusal can still be approved with `MEMRO_ALLOW_WIP_COMMIT=1`.
   Pass `--no-hooks` to skip lifecycle hooks. `disconnect` removes Memro's
   registrations.

Existing settings and other servers are kept; the original file is saved
once as `<file>.memro-backup`. Restart the tool afterwards.

---

## Checks before landing

After each rebase, `memro land` checks the combined worktree before tests.
The main checkout's root files select the checks. All detected languages run.

| Configuration | Check |
| --- | --- |
| `tsconfig.json` | `tsc --noEmit` |
| `go.mod` | `go build ./...` followed by `go vet ./...` |
| `pyrightconfig.json` or `[tool.pyright]` in `pyproject.toml` | `pyright` |
| `mypy.ini`, `.mypy.ini`, `[mypy]` in `setup.cfg` or `[tool.mypy]` in `pyproject.toml` | `mypy .` when Pyright is unconfigured |

In the main checkout's `.memro/land-test`, keep the test command on line
one or leave that line blank for detection. One or more `check:` lines
below it replace the detected checks. For example, a nested project can use

```text
npm test
check: npm run typecheck
check: go -C server vet ./...
```

`--test` overrides only the test command. Checks run even without tests.
If an automatically detected checker is missing, land names it and skips it.
Install the tool or add a `check:` line to require it. A missing explicit
checker, a failed check or a timeout stops the landing and releases the queue.
Each check has 120 seconds at most.
Set `MEMRO_LAND_CHECK_SECONDS` to a smaller positive value to shorten it.

On failure the CLI reports compiler diagnostics and looks for matching files
and symbols in up to five recent local fast-forwards since the branches split.
These matches are clues. When local history is unavailable, the CLI labels
any previous handoff as unverified.

## Configuration Scope vs. Memory Identity

`--project` adds a configuration for this checkout and leaves your machine-wide
setup in place. To use a different account, set `MEMRO_API_KEY` for this
project in your shell or secret manager before running connect. Launch Claude
Code or Codex from that same environment. Passing `--key` to connect alone
does not change the account those tools use at startup.

### Keeping the key out of project files

By default, project setup for Claude Code and Codex reads `MEMRO_API_KEY` from
the environment. Set it in the environment that launches each tool. Each
teammate should use their own key.

```bash
npx memro-cli@latest connect --project --client claude,codex
```

Memro skips project clients that require a raw key. Use machine-wide setup for
those clients. If you explicitly choose `--inline-project-key`, all selected
project clients store the key in their config files. Keep those files private.
Adding a file to .gitignore cannot protect a file Git already tracks.

If you reconnect after storing a key inline, Codex's first backup at
`.codex/config.toml.memro-backup` can still contain the raw key. Delete the
backup or exclude it from Git before committing project files. Rotate the
key if it was ever committed.

Claude Code asks once, the first time you run `claude` in the project, before
it uses a server from a shared `.mcp.json`; approve `memro` there.

Codex reads a project's `.codex/config.toml` only in folders you have trusted:
open Codex in the project once and choose to trust it. Until then it uses your
global Memro setup, and `npx memro-cli doctor` says so.

---

## Hosted Workspace SSH

Open an interactive shell in a hosted workspace with a one-hour Memro SSH
certificate:

```bash
npx memro-cli ssh <workspace-name-or-id>
```

On first use, the CLI requests a Memro email code and exchanges it for a normal
account session. It keeps that session in `~/.memro/ssh-session.json` with
owner-only permissions; it is separate from the API key used by Memro tools.
Remove that file to sign out, or set `MEMRO_SESSION_TOKEN` for an existing
session. API keys cannot issue workspace SSH certificates.

For SSH-aware tools, write entries for workspaces you can access to
`~/.ssh/config`:

```bash
npx memro-cli ssh --config
ssh memro-<workspace-id>
```

The command refreshes the short-lived certificates and replaces only Memro's
managed config block. Run it again after one hour. VS Code Remote-SSH, Cursor,
and JetBrains Gateway can connect using the `memro-<workspace-id>` host entry.
`scp` and `rsync` can use the same host alias, for example:

```bash
scp ./notes.txt memro-<workspace-id>:/workspace/notes.txt
rsync -av ./src/ memro-<workspace-id>:/workspace/src/
```

SSH access follows the workspace owner/team-admin rule. The CLI creates a new
temporary user key when it requests a certificate; `ssh <workspace>` removes
it when the session ends. `ssh --config` stores the key and one-hour
certificate under `~/.memro/ssh` and writes paths in OpenSSH-compatible form.
Running `ssh --config` again replaces those files. The Memro server never
receives the private key. Agent forwarding, X11, and remote port forwarding
are disabled; local forwarding to a workspace's own loopback address is
available for previews. The sandbox has no external network and the tunnel
does not open a host SSH port.

## Commands

```bash
# Connect globally (default)
npx memro-cli@latest connect [--client cursor,claude] [--yes]

# Connect for the current project
npx memro-cli@latest connect --project [--client cursor,claude] [--yes]

# Explicit scope
npx memro-cli@latest connect --scope user
npx memro-cli@latest connect --scope project

# Status, checks and disconnect
npx memro-cli status [--project]
npx memro-cli doctor [--client ...]
npx memro-cli disconnect [--project] [--client ...]
```

### Updating Memro

Run `memro update` to install the latest stable global CLI and upgrade existing
hooks. If your CLI predates this command or you only use npx, start with
`npx memro-cli@latest update`. You stay connected and keep your settings.

- `memro --version` or `memro -v` shows the running CLI, installed hooks,
  last reported coordinator build and cached npm release. It works offline.
- `memro update --check` asks npm for the latest release without installing it.
- In offline mode, add `--yes` to either update command to allow npm access.

Automatic hook updates respect your opt-out and preserve newer releases and
same-version patches. The coordinator reloads when idle. If Memro warns about
an older coordinator, wait until agents finish, then run `memro local off`,
`memro local on` and `memro doctor`. Restart open tools to load a new MCP launcher.

### Checking a setup

With an account key, doctor posts a temporary, content-free agent status
and checks that the same session and hostname appear on the account board.
It uses the configured local coordinator when available, otherwise it posts
directly. It releases the probe after the check. If cleanup fails, the lease
expires after 30 seconds. A successful check verifies the reporting path.
Individual tools may still need setup or approval.

`npx memro-cli doctor` checks every tool that has Memro, from the folder you
run it in:

```
│  ✔ Claude Code   project ./.mcp.json · key $MEMRO_API_KEY · 25 tools
│                  overrides ~/.claude.json
│  ! Codex         global ~/.codex/config.toml · key in the file · key rejected
│                  no Memro note in its instructions: it uses Memro only when asked
│  ! Cursor        installed, Memro not added · npx memro-cli@latest connect --client cursor
```

- **Which config is used.** Inside a project, a project config replaces the
  global one (for Claude Code, a private `--scope local` server beats both).
  The other file is listed as overridden.
- **Where the key comes from** (the file, or a variable such as
  `$MEMRO_API_KEY`), and whether that variable is set.
- **Whether the Memro server accepts the key**, by asking it for its tools.
  A rejected key, an unreachable server and a missing variable each get their
  own message.
- **Whether the tool has the "use Memro automatically" note**, in its global
  or project instructions.

It exits with 1 when a tool needs attention, so it can run in CI. It reads
the tools' config files and asks the Memro server directly; it can't see what
a running tool loaded, so restart a tool after changing its config. Note that
`claude mcp list` and `claude mcp get` show the global server even inside a
project whose `.mcp.json` overrides it; Claude Code itself uses the project's.

### Options

* `--project`: Configure the current working directory instead of global user configs.
* `--scope <user|project>`: Explicitly select configuration scope (`user` default).
* `--client <ids>`: Only configure these tools, comma-separated (e.g. `--client claude,cursor`).
* `--key <key>`: Use a specific API key (`memro_sk_...`) instead of default credentials.
* `--inline-project-key` allows the raw key in project files. Keep those files private.
* `--env-key`: Claude Code and Codex read the key from `$MEMRO_API_KEY` instead of storing it (see above).
* `-y, --yes`: Configure every detected tool without prompting.
* `--no-instructions`: Do not add Memro guidance to instruction files (`CLAUDE.md`, `AGENTS.md`, etc.).
* `--no-hooks`: Do not add the hooks. Besides claiming each file before it is edited, they save rules you state in a prompt ("never…", "always…", "from now on…") and show a repo's saved rules at every prompt. They go into `.memro/rules.md` in the repo: edit it by hand or with `npx memro-cli rules` (`rules edit <n> <text>`, `rules delete <n>`, and `rules import` for rules saved in your account earlier), and commit it to share them.
* `--no-memory`: Set up coordination only, without the memory tools.
* `--tools lite|developer|full` selects the tools a client sees. New offline clients with file hooks use Lite. New hosted connections use `developer` for coding tools and `lite` for Claude Desktop. Hosted Lite also includes `update_memory`. Reconnecting to the hosted service preserves the prior choice unless you pass the flag. [Session measurements](https://github.com/memrohq/memro/blob/main/mcp/README.md#tool-profile-cost).
* `--staging`, `--local` or `--api <url>`: Target another Memro server (e.g. self-hosted: `--api https://memro.example.com`).

**Update notice.** Once a day, quick commands (`status`, `doctor`, `agents`, `send`, …) ask npm for the latest `memro-cli` and, if it's newer, end with one line saying so. It never runs offline (`connect --offline`), in CI, or when output isn't a terminal. Turn it off with `MEMRO_NO_UPDATE_CHECK=1` (or `NO_UPDATE_NOTIFIER=1`).

---

## Any other MCP client

Streamable HTTP at `https://mcp.memro.co/mcp` with the header
`Authorization: Bearer <memro_sk_ key>`.

---

Repository: [github.com/memrohq/memro](https://github.com/memrohq/memro) · Documentation: [https://memro.co](https://memro.co)
License: Source available under [PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0). Free for non-commercial use; commercial use through Memro Cloud or a commercial license.

### Share existing memories with a team

Sign in with `memro login`. In the dashboard, open **Organization → Share existing memories**, or preview a selection in the terminal.

```sh
memro share --team <team-id> --project <project-id>
memro share --team <team-id> --topic checkout
memro share --team <team-id> --all
```

Review the count, projects and sample. Repeat the same command with
`--confirm <preview-token>` to share. If the selection changes, preview it
again. Only your personal memories covered by the team policy are eligible.
Profile memories stay private. Each shared memory keeps its author and has an
audit entry. Keep the batch ID to undo that share later.

```sh
memro share --team <team-id> --undo <batch-id>
```


### Check for opposite offline rules (experimental)

Create an empty file named `check-contradictions` next to `local.json` in the
local profile and restart the coordinator when idle. Remove the marker and
restart to disable the check. It is off by default on Node and Blood.

For example, save “Always use checkout.” followed by “Never use checkout.”
The save reports the earlier ID. Recall shows both notes and which was saved
later, even if the result limit is one. A token budget can omit the entire
pair. Both originals stay in history. The links are rebuilt from visible
notes in save order, so removing the marker leaves the database unchanged.

This first pass recognizes only single-line English `always use` and
`never use` rules with the same short ASCII subject, project and memory type.
The subject is case-sensitive. It can miss paraphrases or more complex rules.
A warning asks you to check the decision. It grants no permission to act.

### Review duplicate offline memories

Run `memro duplicates <project-id>` to preview pairs in one local project.
The Blood binary accepts the same arguments with its explicit `MEMRO_HOME`.
Review the full text and IDs. Word overlap alone can confuse two decisions
with different meanings, especially when punctuation matters.

To keep the most recently saved wording, stop the local coordinator when
agents are idle and run `memro duplicates <project-id> --confirm <older-id> <newest-id>`.
Confirm each older note separately. Both engines recheck the pair under the
writer lock. A stale selection or an active coordinator refuses the write.
Only current, plain local SQLite notes of the same project and memory type
qualify. Unknown metadata, team notes and global memories are excluded.

A confirmed merge records a visibility cutoff in SQLite. The original note
bytes and existing receipts stay intact. Current recall shows the newest
wording. Earlier snapshots can still see the originals. The cutoff applies
only to updated local readers. It does not consolidate cloud data or rewrite
existing exports. Node requires its built-in SQLite support.

For cloud data, the authenticated API offers a separate review.
`GET /memory/duplicates/{newer-id}` returns up to 20 older private candidates
from the same owner, project, type and topics, using stored vectors from
the configured model at cosine similarity of at least 0.95. A high score is
only a suggestion. To keep the newer text, send
`{"older_id":"<older-id>","confirm":true}` to
`POST /memory/duplicates/{newer-id}`. The server rechecks the pair before
archiving the older memory. The ordinary restore endpoint can recover it.
No new embedding request is made by the review.
