# Semantic conflict warnings: precision and recall (2026-12-25)

`node bench/coordination/semantic.mjs --check --out bench/runs/coordination/20261225-semantic/results.json`

Planted two-branch cases in JavaScript, TypeScript, Python and Go, run through the real CLI scanner and server matcher. No model, account or database.

| | High-severity recall | False positives |
|---|---|---|
| Before the rename/move fix | 20/28 (71%) | 0/33 |
| After | 28/28 (100%) | 0/34 |

Every miss was a renamed or moved function: its old name and path were dropped before the status was published. The extra quiet case after the fix is a Go file moved inside its package.

These are planted cases. They show the listed patterns work, not how often real conflicts are caught. Not covered: re-exports, dynamic calls, uncommitted edits, `medium` and `low` severities, and warning delivery to a live agent (#265).

| Planted change | Should warn | Cases | High warnings | Any warning |
|---|---|---|---|---|
| signature change + new caller | yes | 4 | 4 | 4 |
| rename + new import | yes | 4 | 4 | 4 |
| removed export + new caller | yes | 4 | 4 | 4 |
| deleted file + new caller | yes | 4 | 4 | 4 |
| moved file + new caller | yes | 4 | 4 | 4 |
| body-only change | no | 4 | 0 | 0 |
| same name in another package | no | 4 | 0 | 0 |
| other symbol of a changed file | no | 4 | 0 | 0 |
| name only in a comment or string | no | 4 | 0 | 0 |
| unrelated edits | no | 4 | 0 | 0 |
| file moved inside its package | no | 1 | 0 | 0 |
| column rename + query | yes | 3 | 3 | 3 |
| query on another column | no | 3 | 0 | 0 |
| same column in another table | no | 3 | 0 | 0 |
| route removed + client | yes | 2 | 2 | 2 |
| client of another route | no | 2 | 0 | 0 |
| route moved in its file | no | 2 | 0 | 0 |
| env var renamed + read | yes | 3 | 3 | 3 |
| read of another env var | no | 3 | 0 | 0 |

