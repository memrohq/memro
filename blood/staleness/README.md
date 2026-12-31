# Advisory memory flags

Local CLI, Node MCP (including lite) and standalone Blood MCP highlight **may be stale** after ranking. This label asks for a review. It does not contradict, supersede, delete or lower the rank of a decision. A tight token budget keeps the original response if annotations would displace a note.

## What triggers the label

A single exact repository-relative file or recognized function must have changed in at least **three commits** and accumulated **40 added plus deleted lines** since the save. Only Git committer timestamps strictly after `created_at` count. One edit, uncommitted work, changes before the save, other projects and global notes do not qualify. The thresholds are heuristics.

Use a path such as `src/cart.js`, a call like `compileWidget()` or an identifier in backticks. Function evidence comes from Git hunk headings with an opening parenthesis. Ambiguous functions in multiple files are skipped. This intentionally misses some languages, multiline signatures, paths with spaces, renames and older changes outside the 64-commit window. An absent label is no assurance of freshness.

The flag contains the reference as written, the change count and the number of commits. The result keeps the writer label (`saved_by`), timestamp (`created_at`) and project (`project_id`). New offline saves also retain an allowlisted channel (`saved_via` is `cli` or `mcp`). Attribution is client-supplied. Older notes may lack a writer or channel.

## Scope and cost

Launch MCP from the checkout. Set `MEMRO_PROJECT` to its project ID for standalone Blood. Node can also use the existing project marker or Git remote identity. A request for a different project cannot select another checkout. HTTP coordinators can serve multiple checkouts, so the annotation belongs to the calling client. It never sends patches to the coordinator or augments filtered `MEMRO_CONTEXT` results. Set `MEMRO_STALE=0` to turn off history checks.

The client uses two fixed Git commands with a 250 ms timeout each. They never take a path or revision from a note. External diffs, text conversion and lazy fetches are disabled. No code is stored. Both clients skip history over 4 MiB. Node bounds the child buffer and Blood checks the captured output after the command returns. Missing Git, unsupported options or unavailable history leave the original result intact. A running client checks HEAD at most once every two seconds and reuses the parsed counts while it stays unchanged.

## Shared checks

With Node 24, Git and a release build from `blood/coordinator`, set `MEMRO_BLOOD_TEST_BINARY` to its absolute path and run `node blood/staleness/check.mjs`. The test creates a temporary Git checkout, private SQLite stores and loopback servers on assigned ports. It checks both clients with their respective engines, the local CLI and Node lite, including cache refresh after a new commit. Add `--measure` for 1,000 notes, 66 commits and 200 warm JSON-RPC recalls per configuration. The first sample follows a ping and includes lazy initialization. The unchanged-HEAD sample follows a two-second pause. No timing threshold gates CI.
