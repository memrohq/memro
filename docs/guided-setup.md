# Set up Memro and try a handoff

Run `npx memro-cli@latest connect` in a terminal. On a new machine, choose **Quick start on this computer** for all projects, keyword search and all three features. There is no account or model download. Check the detected tools, then review the settings. Choose **Set up Memro** to apply the settings. Setup checks the saved configuration without creating sample memories.

To customize the setup, choose **Only on this computer** or **Memro Cloud**. Select all projects or run inside a repository to select only that project. Use Space to change checkboxes, Enter to continue, and Left or Backspace to revisit an answer. Cancel at review to leave tool configuration unchanged.

| Feature | What the selection installs |
| --- | --- |
| Memory | Tools for saving and recalling decisions. The review shows where memory and query text go. |
| Coordination | Hooks for file claims and conflict warnings. This also works without memory tools. |
| Messages | Inbox delivery in supported hooks. Messages alone checks the inbox on prompts, or at Stop in Cursor, without claiming files. |

These choices control what setup adds to selected tools. Reinstalling hooks changes their mode. Skipping installation leaves existing integrations in place. Use `npx memro-cli disconnect` to remove a previous setup. Turning off message delivery leaves ordinary messages unread. Coordination can still display conflict guidance. Windsurf cannot use the messages-only option.

For local memory, choose a file or a local server when Docker is available. The search picker shows available options, the size of any model download and whether an embedding provider receives memory and query text. To switch file storage back to keyword search, run `npx memro-cli embeddings use keywords`. Run `npx memro-cli@latest connect` again to change the setup.

Restart the selected tools. In Codex, run `/hooks` once and approve Memro if you installed hooks.

## Practice later

Run `npx memro-cli tour`. Choose a rule for a practice file, watch the second agent wait, then hand off the file and check the edit. The tour uses an isolated workspace and test coordinator. Quitting the tour leaves setup intact. The standalone Blood client has the same exercise with `memro-blood tour`.

For unattended setup, specify the tools, for example `npx memro-cli@latest connect --offline --client codex`, or pass `--yes` for all detected tools. These shortcuts skip the review and never start the interactive tour.
