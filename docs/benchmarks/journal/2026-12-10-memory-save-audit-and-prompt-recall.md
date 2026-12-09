# 2026-12-10: What Agents Save, and Should the Prompt Hook Recall?

- **Date**: 2026-12-10
- **Data**: one real account (the Memro founder's), 647 memories; 174 added 26 Nov–9 Dec
- **Cost**: $0 (reads and searches against the account; no model calls)
- **Raw results**: not published, because they are the account's private memories (other projects included). Only counts are given here.

## 1. Audit: what got saved

Of the 174 new memories, 75 came from the GitHub connector and 99 were saved by agents through `remember` (all via MCP; the hooks save only rules the user types).

| Group (overlapping) | Count of 99 |
|---|---|
| Useful, lasting facts and decisions | ~60 |
| No project name, hard to recall out of context | ~14 |
| Near-duplicates of an existing memory | ~7 |
| Status snapshots that went stale ("PR open", "next: …") | ~7 |
| Another project's memories in the same account | 8 |

No secrets: the one pattern match was `memro_sk_...` quoted as an example in a PR description. The 21 bad ones were fixed or merged with `update_memory` and archived with `delete_memory` (both keep history).

One miss was recall, not saving: a memory saying the HN account was penalised existed, but no recall was made before advising to post there.

## 2. Pilot: search by the user's prompt

To test showing memories at each prompt, 20 real prompts from one session went to `/search` (top 3). 12 had a memory they should surface.

| Filter | Shown | Relevant |
|---|---|---|
| similarity ≥ 0.4 (the file lookup's cut-off) | 21 | ~10 |
| ≥ 0.4 and the memory names the repo | 16 | ~9.5 |

- Both HN prompts found the HN memory (0.46, 0.43).
- "publish this repo to prod" ranked another project's deploy memories first (0.53).
- Similarity alone doesn't separate relevant from off-topic: noise scored up to 0.50.

## 3. Decision

- Shipped: save guidance that asks agents to recall before acting on something with a history, to name the project and date decisions, to update instead of duplicating, and to skip stale status (memrohq/memro PR #162).
- Not shipped: prompt-time recall, even as an opt-in. At 40–50% off-topic it would add noise to every prompt.

## 4. What's Next

Memories saved with their project (repo) and searched within it, then rerun this pilot. Needs a server change, so after the feature freeze.
