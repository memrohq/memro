# Opt-in pull request check

This composite action checks added text against the base commit's
`.memro/rules.md` and reports changed paths that overlap unexpired claims.
The sample workflow lives outside `.github/workflows`. Installing Memro
alone changes nothing. Existing Node hooks continue to work independently.

## Trust and setup

1. Decide whether publishing claim paths is acceptable. **Anyone who can
   read repository variables can see these paths.** Workflows, including
   those running for forks, may expose them. Treat all variable values as
   public. Never include tokens, private filenames, intent text, agent
   names or credentials. Leave the action disabled for sensitive projects.
2. Arrange a trusted publisher outside PR jobs. Every minute it reads the
   current active claims for this project from the owner's coordinator or
   authenticated Memro API. It maps the exact repository prefix to
   repository-relative paths and writes a complete `MEMRO_PR_CLAIMS`
   repository variable. Keep authentication for that read on the trusted
   machine. Use a GitHub App installation token or fine-grained token
   limited to this one repository with
   [Variables write permission](https://docs.github.com/en/rest/actions/variables#update-a-repository-variable)
   for the publisher only. This permission allows changing other repository
   variables too. No publisher, credential or GitHub setting is installed
   by this action.
3. Copy [example.yml](example.yml) into a dedicated workflow in the
   consuming repository. Replace `REVIEWED_SHA` with a reviewed full commit
   of memrohq/memro containing this action. Keep the remote action pinned.
   Never load a local action from a contributor's branch. Enable the job
   only by setting the nonsecret repository variable `MEMRO_PR_CHECK` to
   `enabled`. Remove that opt-in to disable it.

The only event is `pull_request`. The example grants only `contents: read`.
The pinned checkout uses GitHub's automatic read token without persisting
it. No user secrets, Node installation, API writes or PR comments are
needed. Use a fresh GitHub-hosted Ubuntu x64 job with no earlier checkout
or untrusted steps. The action downloads the pinned, checksum-verified
Blood 0.0.28 compiler and builds the trusted checker. Python's standard
library reads Git objects and prepares data. The PR supplies no executable
code to the checker.

## Snapshot contract

Example with illustrative timestamps in whole Unix seconds.

```json
{"repository":"owner/project","as_of":1800000000,"claims":[{"path":"src/billing","expires":1800000300}]}
```

Use the observation time for `as_of`. Stop publishing on incomplete reads.
An empty list means a successful read with no holds. Never publish a fake
empty list to recover from errors. Exclude released holds. Include active
file and directory claims using canonical paths, without a repository
prefix or trailing slash. A fresh snapshot is a point-in-time check.
Later acquisitions and early releases can change the result. The check
flags any overlap, including the author's own claim, for human review.

The check fails on absent, malformed, future, wrong-repository or older
than five-minute snapshots. Long queue delays can make snapshots expire.
Check the publisher and use a fresh PR event in that case. Claims that
expire before the check runs are ignored. The private Memro coordinator
is never contacted from the runner.

## Scope and tests

- The synthetic merge must have the event's exact base and head parents.
  Both sides of a rename and deleted files participate in claim checks.
  Only added UTF-8 text is scanned for literal bans. Files with NUL bytes
  and the rules file itself skip the text check.
- Use top-level bullets such as “Never use `eval`” or “Avoid moment”.
  The matcher supports explicit backtick bans and simple bare-name bans,
  with case-sensitive identifier boundaries. Suggested replacements and
  general prose are outside the matching scope. This is a subset of the
  Node edit hook's rule grammar.
- The job returns 0 on success, 1 on findings and 2 for incomplete input
  or checker errors. Limits include 512 paths, 256 terms, 64 KiB of rules,
  a 48 KiB snapshot and 4 MiB each for patches and prepared input.
  Logs show up to 50 affected PR paths and rule line numbers, omitting
  claim details and added text.

Run locally with Blood 0.0.28, Git and Python 3.10+ from this directory.

```sh
blood pkg fetch
blood --frozen check
blood --frozen test
out=$(mktemp -d)
blood --frozen build --release -o "$out/check"
MEMRO_PR_BINARY="$out/check" python3 -B test_check.py
```
