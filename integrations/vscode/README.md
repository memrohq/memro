# Memro for VS Code

See who holds a file while you edit it. VS Code can use the local coordinator that Memro's CLI hooks use, including in offline mode. The two automatic coordination settings and file memory hover are off by default.

## Try it from source

1. In the repository, install the CLI dependencies with `npm ci --prefix cli`. In `integrations/vscode`, run `npm ci` and `npm test`.
2. Open the extension folder in VS Code and press F5. Open a trusted Git checkout in the development window.
3. If you already use the local coordinator, keep it running. For an MCP account without a local coordinator, run **Memro: Set API Key** once. VS Code stores this key in its secret storage.
4. Enable **Memro › Check On Open** in user settings. Have another agent claim a file or its folder and switch to the file. The warning shows the holder and available task details. **Message the agent** lets you type a message for the current holder. Memro checks the holder again before queuing the message for up to two hours. **Edit anyway** dismisses the warning without taking over the claim.
5. Leave automatic claiming off and type after a second agent takes the file. Memro checks again as you type, at most once per second, and warns when the holder changes. You can keep editing.
6. With an offline coordinator running, click the session count in the status bar or run **Memro: Open Local Board**. The count groups live claims by session across the coordinator, just like `memro board --web`. One agent holding several files counts once. The warning stays visible in the status bar while the active file is held.
7. To make your own edits visible, enable **Memro › Auto Claim On Edit**. Type in an unclaimed file, check the board in a second session, then save and check that the hold disappears.

## Agents in the sidebar

Open **Memro → Agents**, or choose **View active work** from a held-file warning. Each live session appears once with its machine, task, state and held paths when available. **Refresh agents** checks again. With Check On Open or Auto Claim On Edit enabled in a trusted workspace, the tab follows the same updates as the status bar and can work offline. Otherwise the tab asks the configured MCP server when opened or refreshed.

## Local board

The command uses the same read-only, 15-minute ticket as `memro board --web`. It verifies the coordinator before requesting a ticket and opens the loopback page directly. No CLI subprocess, API key or additional server is needed. The Node and standalone Blood coordinators both work. Tickets are minted only on request. Keep the link private.

The board shows global notes plus notes scoped to the active file's project marker or repository identity, when available. Without a project it shows only global notes. Opening the board requires a trusted local window because a remote extension host and the browser can have different loopback addresses.

## Memories about this file

Enable **Memro › File Memories** and hover over the first line of a file in a trusted Git workspace. The hover shows up to six entries, including up to three rules from `.memro/rules.md`. Each entry must name the file by its repo-relative path or that path prefixed with the repo name. VS Code renders entries as text.

Open the repository root or a parent folder. Memro skips metadata above the workspace. It uses the project's `.memro/project` marker or the repository identity derived from its remote. Without either, only local rules appear. When a local coordinator is enabled, recall uses its offline memory. If it cannot serve memory, the hover shows matching local rules and does not retry against the cloud.

## What gets shared

| User setting | Default | Behavior |
|---|---|---|
| `memro.checkOnOpen` | Off | Check live file and folder holds when switching files or typing. Show the local session count. No claim is made. |
| `memro.fileMemories` | Off | On first-line hover, send the repo name, relative path and project ID to the local coordinator or, if disabled, the configured MCP account. File contents and local rules stay on the computer. |
| `memro.autoClaimOnEdit` | Off | Request a 90-second hold when typing. Further edits renew it after 25 seconds. Save, close or 60 seconds without changes releases it. |
| `memro.mcpUrl` | `https://mcp.memro.co/mcp` | MCP endpoint for a saved key. Self-hosted servers require HTTPS except on localhost. |
| `memro.sessionId` | `default` | Session for manual MCP commands. Automatic holds have a separate ID per window. |

Automatic coordination skips untrusted workspaces, files outside Git, hidden paths and dependencies under `node_modules`. A hold includes the repository name, relative path and a window ID containing the machine name. The local coordinator also gets the checkout path and an opaque repository ID when available. Its existing sync settings apply. The extension sends no file contents in a claim. Messaging sends only the text you enter, the recipient and the editor session ID to the same service that reported the hold. A queued message may wait until the agent resumes.

## Troubleshooting

If a configured local coordinator is unavailable, the extension stops automatic coordination until it can verify the local service. Check `memro doctor`. It never retries those edits against a cloud account. Background checks never ask for credentials.

For memory commands such as **Remember** and **Recall**, configure the MCP connection separately. **Memro: Sign Out** removes its key from VS Code. Automatic local coordination is independent of this key. Disable both automatic options to stop editor checks and holds.
