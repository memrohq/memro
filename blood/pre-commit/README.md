# Experimental pre-commit check

Opt in per repository. With the Memro local coordinator running, add
the following line to the existing executable Git pre-commit hook, using
the absolute path of your trusted Memro checkout. Keep any existing
checks. Git runs this from the worktree root.

```sh
node /absolute/path/to/memro/cli/src/pre-commit.js || exit 1
```

The hook uses the Codex or Claude Code session environment. Otherwise set
`MEMRO_SESSION_ID` to the session shown by `memro agents`. The check fails closed when the coordinator is down, the session is
unknown or a claim is missing. A person can bypass it for one commit with
`git commit --no-verify`, which also skips other pre-commit checks and the
commit-msg hook. The check reads local holds and never claims or releases files.
A directory hold covers descendants. Renames require both old and new
paths. The guard runs locally.

Only staged additions are checked against the indexed version of
`.memro/rules.md`. The same literal bans recognized by the edit hook
apply, for example "Never use `eval`". The rules file itself is exempt
from the text check. General prose and binary contents are outside the
matcher. No checkout files are executed.

Node handles Git, coordinator verification and rule matching. To use
the optional Blood 0.0.28 coverage check, run
`blood --frozen build --release -o /absolute/path/memro-check-claims`
in this directory and set `MEMRO_PRECOMMIT_BINARY` to that trusted path.
Only paths go to the binary. Node handles missing or invalid builds.
Run `node --test cli/test/pre-commit.test.js` at the repository root
with and without the variable to exercise both paths.
