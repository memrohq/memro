# Try a handoff

After connecting, run `npx memro-cli tour` or use `memro-blood tour` with the standalone build. No account or open editor is needed for the tour. It starts a temporary offline coordinator and uses a private practice file.

1. Press Enter for `const` or type `let`. The planner adds a rule about avoiding `var`, saves a sample cart decision through MCP and claims `cart.js`.
2. A new MCP process recalls the decision from the practice project. The sample editor checks the returned ID and text, combines the remembered quantity with the rule from the prompt hook and shows the proposed edit. The edit hook denies access because the planner is still working.
3. Press Enter to hand off. The editor receives the note, retries under its own lease, writes the sample file and returns the receipt. Press Enter again to remove the workspace.

Type `q` at either decision to stop. The guided editor queues the denied edit until you hand off. Real editors control their own retry behavior. The guide does not launch third-party AI tools or spend tokens.

## Measure the same flow

From the repository root, use Python 3 as the test driver. The command under test and every client it starts use one runtime. Both run with an empty PATH and fresh homes.

```sh
python3 blood/onboarding/check.py node
python3 blood/onboarding/check.py blood /absolute/path/to/memro-blood
```

The driver answers the interactive prompts, keeps the pending edit blocked for 200 ms and checks the saved SQLite note, project and author, then inspects the rule, file and lease on disk before and after handoff. It exercises cancellation separately. Each JSON line reports elapsed milliseconds from the beginning of local setup, including the first step that was not reached on failure or intentional exit. Completion must take less than 60 seconds. The hosted matrix runs macOS arm64, Linux x64 and arm64, and Windows x64.

The times include local CLI setup or native initialization. They exclude package installation, sign-in, human decision time and model latency. Drop-off is measured for the scripted sessions only. No behavior data leaves a user's machine.
