# Experimental local command client

Opt in from a trusted Memro checkout with Blood 0.0.28 and a running offline coordinator. The normal CLI is unchanged. From this directory run

```sh
blood pkg fetch
blood --frozen test
blood --frozen build --release -o bin/memro-client
bin/memro status --local-json
bin/memro claims --local-json
bin/memro recall --local-json 'what did we decide'
bin/memro recall --local-json --project shop 'what did we decide'
```

Use `bin/memro-client.exe` and `bin/memro.cmd` on Windows. The launchers try the native binary for these opt-in commands, then use the sibling Node implementation if it is missing or fails. Ordinary invocations use the existing Node CLI. No credentials are sent until the local coordinator proves it knows the profile token. Only offline profiles on a dedicated local port are supported. No daemon starts and no network download occurs.

Status reports coordinator availability. Claims returns the active coordination response. Recall uses the coordinator's own search, with global notes only unless an explicit project ID is provided. This avoids guessing project identity from a checkout. The normal Node CLI retains its automatic project lookup and formatted output.

## Measurements

Apple Silicon, 30 separate processes per command, three synthetic notes, warm Blood coordinator. Each number includes process launch, proof and response parsing. The Node comparison runs the same local JSON client. Times are median / p95 in milliseconds.

| Command | Native binary | Shell launcher | Node fallback |
| --- | ---: | ---: | ---: |
| status | 3.39 / 3.68 | 9.58 / 15.99 | 92.49 / 95.74 |
| claims | 3.55 / 3.79 | 10.07 / 10.98 | 94.10 / 115.78 |
| recall | 3.93 / 5.89 | 9.88 / 11.69 | 100.66 / 193.59 |

Set `MEMRO_CLIENT_BENCH=1` when running `cli/test/blood-client.test.js` with absolute paths in `MEMRO_CLIENT_TEST_BINARY` and `MEMRO_BLOOD_TEST_BINARY`. The launcher measurement requires the client built at the path above.

## Opt-in prompt line

For Claude Code, set the status line command to the absolute path of `bin/memro statusline --prompt --claude`. This reads the prompt JSON session_id from stdin, including UUIDv7 shortening, without writing the input to disk. For other prompts, set MEMRO_SESSION to your hook session ID and invoke `bin/memro statusline --prompt` from the prompt command. It prints a single line such as `Memro | claims 1 | messages 2 | inbox 1`. Claims exclude released history. Messages count active inbox intents for that session, and inbox counts those without hook receipts. Without a session both message counts appear as dashes. The command never displays text or writes receipts. Against older Blood coordinators without messaging, the counters show dashes. The standalone coordinator accepts `MEMRO_SESSION=alice memro-blood send bob 'Ready to review'` and `MEMRO_SESSION=bob memro-blood inbox` with MEMRO_HOME set. Inbox returns JSON for that session and leaves receipts unchanged. Both engines keep the latest 500 local messages in memory until expiry or restart. The native client does not wake agents. Node fallback uses the same counters.

On Apple Silicon across 30 new processes per case, the direct native command measured 2.72/3.08 ms median/p95 against Node and 2.59/3.04 ms against Blood. The Node fallback took 89.65/101.94 and 59.79/61.76 ms respectively. These exclude shell wrapper time. Use PROMPT_BENCH=1 with the test variables above.
