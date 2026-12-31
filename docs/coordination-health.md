# Coordination health

Open **Team metrics**, choose your account or team and select **All projects**. Choose seven or thirty UTC days. The agent selector suggests the 100 most recently active sessions in that window. Enter any session ID for its latest 100 recorded events, including retained file claims, releases, task events and hook warnings. Use Refresh for new observations.

Run `memro timeline <session>` for the same account timeline. Without an account, this command reads the latest matching events in the two local hook logs. It does not send the log to a server. The shared CLI works with the Node and Blood coordinators. Standalone clients that do not emit hook logs have no local hook samples. Use `memro doctor` for this machine's hook duration and timeout counts.

## Reading the charts

- Quiet-holder percentage is the share of blocked checks where the holder missed its heartbeat threshold. It estimates possible false blocks. The holder might still be working.
- Warning delivery measures the server interval to the first live hook receipt. It cannot establish whether a person read the warning. Older receipts with no duration are excluded.
- Expired attempts count recorded heartbeat gaps. Recovery measures elapsed time from the gap to recovery of that same attempt. A recovered attempt appears on its recovery day.
- Accepted overlaps count tasks created despite a task overlap warning. Intentional parallel work can count. A matching title alone cannot establish that work was duplicated.
- Machine freshness is a snapshot of the last presence sync. The daily duration charts use p95. Blank days mean no samples.

The server uses existing scope permissions and event records. Block and overlap diagnostic writes are best effort. Projects with a separate coordination scope are not rolled into the parent account.

## Optional hook timing

The CLI keeps timing on this machine by default. To share successful hook timings with a connected account, set `MEMRO_SHARE_HOOK_TIMING=1` in the environment that starts your tool. Restart the tool after setting or unsetting the variable. Sharing also requires intent sharing to be enabled. The optional report contains the session, operating system, hook event and elapsed milliseconds with normal coordination routing metadata. It omits prompt text, commands and file contents. Offline-only setups never send these reports to the account.
