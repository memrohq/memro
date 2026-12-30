# Memro for VS Code

See who holds a file while you edit it. VS Code can use the local coordinator that Memro's CLI hooks use, including in offline mode. Both automatic options start off.

## Try it from source

1. In the repository, install the CLI dependencies with `npm ci --prefix cli`. In `integrations/vscode`, run `npm ci` and `npm test`.
2. Open the extension folder in VS Code and press F5. Open a trusted Git checkout in the development window.
3. If you already use the local coordinator, keep it running. For an MCP account without a local coordinator, run **Memro: Set API Key** once. VS Code stores this key in its secret storage.
4. Enable **Memro › Check On Open** in user settings. Have another agent claim a file or its folder and switch to the file. The warning shows the holder and available task details. **Edit anyway** dismisses the warning without taking over the claim.
5. To make your own edits visible, enable **Memro › Auto Claim On Edit**. Type in an unclaimed file, check the board in a second session, then save and check that the hold disappears.

## What gets shared

| User setting | Default | Behavior |
|---|---|---|
| `memro.checkOnOpen` | Off | Read the active board and compare the current file with live file and folder claims. |
| `memro.autoClaimOnEdit` | Off | Request a 90-second hold when typing. Further edits renew it after 25 seconds. Save, close or 60 seconds without changes releases it. |
| `memro.mcpUrl` | `https://mcp.memro.co/mcp` | MCP endpoint for a saved key. Self-hosted servers require HTTPS except on localhost. |
| `memro.sessionId` | `default` | Session for manual MCP commands. Automatic holds have a separate ID per window. |

Automatic coordination skips untrusted workspaces, files outside Git, hidden paths and dependencies under `node_modules`. A hold includes the repository name, relative path and a window ID containing the machine name. The local coordinator also gets the checkout path and an opaque repository ID when available. Its existing sync settings apply. The extension sends no file contents in a claim.

## Troubleshooting

If a configured local coordinator is unavailable, the extension stops automatic coordination until it can verify the local service. Check `memro doctor`. It never retries those edits against a cloud account. Background checks never ask for credentials.

For memory commands such as **Remember** and **Recall**, configure the MCP connection separately. **Memro: Sign Out** removes its key from VS Code. Automatic local coordination is independent of this key. Disable both automatic options to stop editor checks and holds.
