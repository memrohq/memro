# Experimental Claude PreToolUse client

This opt-in client avoids starting Node for every edit. One local Node worker runs the existing `hook.js` policy and forwards its exact output. It retains the policy's claim waits, handoff notes, urgent messages, activity state and memory checks. The worker costs an extra resident Node process. This is separate from installing the coordinator.

From a trusted Memro checkout, use Blood 0.0.28 to run `cd blood/hook && blood pkg fetch && blood --frozen build --release -o fast-hook` (use `fast-hook.exe` on Windows). Keep the binary beside the worker. Start the offline coordinator on a dedicated port. In the working directory used by the agent, with that agent's environment, run `node /absolute/path/to/blood/hook/worker.mjs`. Wait for Ready. Point only the Claude Code PreToolUse edit hook at the absolute path of the native executable. On POSIX launch with `exec /absolute/path/to/fast-hook "$PPID"` to carry the parent PID. Without it, no stable parent is inferred. Keep the standard hooks for all other events.

One worker per profile handles one directory and one event at a time. It listens only on ephemeral IPv4 loopback. A private descriptor holds a random process key. The client encrypts each event with AES-GCM, authenticates the reply and never puts edit content in arguments or temporary files. This uses the pre-alpha Blood crypto implementation. Keep it experimental. A missing worker, mismatched directory, busy worker, unsupported event or rejected exchange runs the original Node hook with the original stdin. A lost response can repeat a claim. Restart the worker when changing environment or checkout configuration. Restore the standard Node command before removing the binary. Stop the worker with Ctrl+C. After a hard kill, check that no worker remains before removing a stale `fast-hook.json` from the profile.

On Apple Silicon, 30 launches against a warm offline Blood coordinator in a temporary non-Git directory yielded the following times for repeated uncontested edits. Actual policy cost varies with Git, workspace and lease state.

| Path | Median ms | p95 ms |
| --- | ---: | ---: |
| Direct Node hook | 226.53 | 235.72 |
| Blood plus warm Node policy | 89.61 | 93.78 |
| Overhead outside worker policy, measured per request | 4.30 | 4.92 |

With the native binary built, set `MEMRO_BLOOD_TEST_BINARY` to the absolute coordinator path and run `MEMRO_HOOK_BENCH=1 node parity.mjs`. The fixture uses a private temporary home and port zero. It checks grants, denial, same-session renewal, confirmed native execution and fallback after worker shutdown.
