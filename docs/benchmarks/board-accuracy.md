# Live board accuracy

`cli/test/accuracy.test.js` is the deterministic CI harness. It drives scripted
Claude Code and Codex hook events, including Codex goal mode, a long run, a
simulated second machine, finish and crash, and verifies the structured board
lease within 30 seconds.

For a real Herdr check, run this from a terminal that can access the Herdr
server and is connected to Memro:

```powershell
node cli/test-support/board-accuracy-live.mjs --duration-minutes 30 --interval-seconds 30
```

The sampler reads `agents/<session>` leases from `/coordination/active`, pairs
verified local Herdr workspaces with Herdr's `agent list`, and checks each pane
with `herdr agent wait --until`. It records state labels and session IDs only;
it does not save terminal output, paths, or commands. Results are written to
`~/.memro/hooks/board-accuracy.json`. Accuracy is reported per observed state
as `correct / samples` and percent correct. `unknown` observations are omitted;
Herdr's unknown state is counted as offline.

The sampler needs an interactive Herdr client. An elevated Herdr server can
reject ordinary clients; do not stop a live server to change its mode while
agents are running, because Herdr warns that doing so closes their panes.
