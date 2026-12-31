# Check observed offline grants

This recorder is off by default. Run it only with permission from the people whose local session activity will be observed. An explicit invocation consents to one bounded recording. Nothing is uploaded or installed.

1. In blood/model run `blood pkg fetch && blood --frozen build model.main -o /tmp/memro-model` (choose a private build location on a shared machine).
2. From the repository root, while the local coordinator has a saved state, run `node blood/activity/record.mjs --consent NEW_FILE 60`. Supply a new private file and 1–3600 seconds.
3. Run `/tmp/memro-model --activity < NEW_FILE`. Delete the trace when finished.

The observer watches replacement of local-state.json and samples every 250 ms for expirations. It checks offline selection throughout. Each changed frame contains only integer aliases for path, owner and live lease ID. The alias map stays in the recorder process. No memory store, raw path, session ID, message, handoff text, event body or timestamp goes into the trace. The pattern of activity is still potentially identifying. Files are created exclusively with mode 0600, subject to platform support, and limited to 8 MiB.

Replay checks the offline model's same-path blocking rule, duplicate grants, stable grant identity and reappearance after absence. A failure identifies the frame and rule. A clean trace covers observed grants only. Watch events can coalesce. Missing transitions, denied requests, parent path conflicts, handoff delivery and the cause of a disappearance cannot be inferred. No observed grants is inconclusive and exits nonzero.

Run `node --test blood/activity/check.mjs` with REPLAY_BINARY and MEMRO_BLOOD_TEST_BINARY pointing to absolute paths. Tests use synthetic activity on disposable Node and Blood coordinators, then inject a retired grant into each trace.
