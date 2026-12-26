# Memro for Acode

Bring project decisions from your computer to Android. Save a fix from your phone for the next desktop session. Requires a Memro Cloud account and an internet connection.

1. In Acode, open the command palette and run **Memro: Project memory**.
2. Create a dedicated API key at https://app.memro.co and enter it in the password field. Use the same account as on desktop.
3. Enter the Git remote as **github.com/owner/repo**. If the desktop repo has a .memro/project file, use its ID instead. Tap **Connect and recall**.
4. Search by topic. Results include global memories. Review before using **Copy for chat**, which puts the text on your system clipboard. Nothing is inserted into AI chat automatically.
5. Add a decision with **Remember**. **Agents** lists your account's active agents. Send queues a message for their next action for up to two hours.

The selected project stays fixed even if you change folders. Use **Disconnect / switch project** to clear it and the key. Closing the panel keeps the session until plugin unload. The key is held in memory in Acode's shared runtime. Install only trusted plugins. No files are read. Queries, saved notes and messages go to api.memro.co. Never include secrets.

For a local install, choose Settings > Plugins > + > LOCAL and select the intact ZIP.
