# Memro for Acode

Give Claude Code and OpenCode the same local project memory on Android. No Memro login is required. The agents still need their own model access.

## First run

1. In Acode choose Settings > Plugins > + > Local and select the plugin ZIP. From Welcome, tap Open Command Palette and search for **Memro: Project memory**.
2. Choose a short project name such as **shop**. Tap **Open local memory**. Use the same name for both agents. Changing folders does not switch memory projects.
3. Open Acode Terminal and install Node.js 18 or later with `apk add nodejs` if needed. Install your preferred agent in this Alpine environment.
4. Tap **Share with terminal agents** in Memro. This moves local notes to `~/.memro/acode/notes/shop/` in Alpine and installs the bundled helper. Other projects stay separate.
5. Copy either launch command and run it in the corresponding project directory. For the shop example use one of these commands.

```sh
node ~/.memro/acode/memory.cjs shop claude
node ~/.memro/acode/memory.cjs shop opencode
```

The launcher configures the local MCP server for that session. Use the launcher each time. It supplies up to eight recent notes and asks the model to recall relevant decisions and save durable fixes automatically. Tool use depends on the model and its permission settings. Review permission prompts. Memro does not record whole chats.

## Try it

Tell one agent “We decided to use integer cents for all prices to avoid rounding errors.” After it saves that decision, start the other agent with the same project name and ask how prices should be stored. Reopen Memro to see recent notes, or type to search. No manual save or search button is required.

Other local stdio MCP clients in this terminal can run `node "$HOME/.memro/acode/memory.cjs" shop` with an absolute script path in JSON. The server exposes **remember** and **recall**. No daemon, listening port or npm dependencies are required for the helper.

## Notes for the open file

With a file open, launch **Memro: Project memory**. Check the project name first. Tap **Notes for this file** to find recent matching notes and rules that mention the filename. The search uses the filename alone, so two files with the same name can share results. In cloud mode, **Search Cloud for this filename** sends the filename to Memro.

Select text in the editor before opening the panel to use **Remember selection**. Review the filename and text, remove secrets, then save or cancel. Notes are limited to 4,000 characters. Local saves go to the selected project on this phone, including linked terminal storage when enabled. In cloud mode, **Save to Memro Cloud** sends the reviewed note to the selected cloud project. Opening the panel alone sends neither the filename nor the selection to the cloud.

## Privacy

Notes are plain text in Acode storage or the linked Alpine environment. Clearing app data or resetting Alpine can erase them. Only use trusted plugins and agents. Your model provider can receive recent notes and tool results. Keep secrets out of memories. Project names separate notes, not access permissions.

## Optional cloud mode

Choose **Switch project** then **Use Memro Cloud**. Enter a dedicated key from https://app.memro.co and your repository (github.com/owner/repo) or paste the ID from .memro/project and select **Use the literal value from .memro/project** to preserve a custom ID. Cloud search includes global notes. Agents lists active account agents and lets you queue a message for up to two hours. Cloud requests go to api.memro.co. Disconnect or unload to clear the key from memory. Local notes stay separate.
