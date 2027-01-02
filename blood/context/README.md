# Local memory selection experiment

The default stays unchanged. Set `MEMRO_CONTEXT=1` in the environment of
the local Node MCP process after updating the hooks, or the native Blood
`--mcp` process. Use a
separate process and profile per project and audience. Put
`context-policy.json` in the same Memro settings directory as `local.json`.
Only the local operator should be able to edit the policy. For example,

```json
{
  "project": "shop",
  "audience": "public",
  "labels": {
    "replace-with-reviewed-note-id": "public",
    "another-reviewed-id": "constraint"
  }
}
```

Use the actual project ID and IDs returned by local saves. An empty project
allows global notes only. A project also sees explicitly labeled global notes.
Review the **whole** note before marking it public. A private audience can
use public, fact and private notes. A public audience can use public notes
only. Stale, superseded, unknown and unlisted notes are withheld.
A constraint gets the local reason `shadow`. Its text is withheld. This does
not turn arbitrary prose into an enforced rule. Keep mandatory rules in
the edit hooks. Claims and permissions are independent.

Full and lite Node MCP and native Blood MCP check the profile before and after search.
Missing or changed policy, an explicit project mismatch, an invalid switch,
Docker mode or a search failure returns no optional context. Unset the variable
to restore normal recall. The CLI's explicit history search is unchanged.

The selector examines up to 20 scoped search hits, in order. A note must
match one term for a one-term query, two for two to four terms, and three
for longer queries. Each standalone number in the task must match. For
a count followed by “clips” or “videos”, optionally with one modifier,
the two plural nouns can match. Singular “clip” stays literal in CSS queries.
English negations usually suppress the batch. A request like “verify login
without creating a session” can use a note ending in “before creating a
session” when its preceding text matches the task. The selector compares
words, so it cannot verify the truth of that prerequisite.
Only approved IDs and text fit into the
approximately 300-token budget (1,200 bytes). This heuristic can miss
paraphrases and mixed requests. The authenticated `/context` route first filters by project, reviewed ID,
audience and local record shape. It builds a keyword index only over eligible
rows. Imported ACLs, unknown metadata and unsupported ownership fields cause
abstention. Older coordinators cannot serve this route and return no context.
Ordinary search and its index remain independent. This is a filter for one
MCP process, not an access boundary for other tools or a guarantee about
what an agent will say.

## Preview a task on the offline board

Open the private link from `memro board --web` (standalone Blood uses
`board --web`). Check **Preview optional MCP context** and search for a task.
The preview simulates full MCP with `MEMRO_CONTEXT=1` and default limits
(10 notes, about 300 tokens). It does not enable filtering in any client.
Lite, custom limits and later changes to the store or policy can change the answer.

Only the selected notes and counts of omissions among eligible search hits
reach the preview. Notes denied before ranking are never counted. Missing,
changed or mismatched policy leaves the preview empty and claims visible.
Uncheck the box to return to ordinary project history. The preview does
not record tool use or grant permission to act.

## Standalone Blood selector

From `blood/coordinator`, run `blood --frozen test` and
`blood --frozen build --release -o /tmp/memro-context` using a fresh output
path. Run the binary with `--context-plan`. Supply one JSON document on stdin with at most 20 pre-authorized notes.

```json
{"query":"checkout price","project":"shop","audience":"public","notes":[{"project":"shop","tag":"public","text":"Checkout price includes tax."}]}
```

Output is an ordered JSON array of local reasons, here `["active"]`.
Discard the entire selection on a nonzero exit or invalid result. Never
include the reason vector in a prompt. The binary runs independently of Node.
To compare both implementations from the root,
run `MEMRO_BLOOD_TEST_BINARY=/tmp/memro-context node --test cli/test/memory-context.test.js`.
The 100 synthetic pairs test policy combinations, not real-world accuracy.
