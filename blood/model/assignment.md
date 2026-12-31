# Assignment revisions and delivery

Run `blood pkg fetch`, `blood --frozen check` and
`blood --frozen test -k assignment --show-output` in this directory
with Blood 0.0.28. This extends [#617](https://github.com/memrohq/memro/pull/617).

## Assignment writes

One row has a pool owner or one of two named owners. An outstanding
request remembers the assignee and revision. Up to four ownership writes
can intervene, including a change back to a previous owner and a lost
response followed by a retry. The limit prevents integer wrap and allows
a return, another pickup and an old retry. Path edits and dependency
changes leave the assignment version alone.

The model compares the row-lock check against an independent dirty bit
set on every ownership write since the request read its snapshot. It
requires rejecting a stale request and accepting a current request. Both
ready and queued rows are assignable. The search exhausts **422 states**.
It covers versioned requests. Manual unguarded updates, quota and worker
attempts are outside this model.

* [Store.UpdateTaskAssignment](../../server/internal/store/tasks.go)
  compares the expected owner and revision under a row lock and returns
  the version written in that transaction.
* [Migration 0098](../../server/migrations/0098_task_assignment_revision.sql)
  increments the revision on every assignee or machine write, even a
  same-value update. Store.UpdateTaskDependencies can change readiness
  independently.

## Starting work

A separate model checks the boundary between selecting an eligible task
and calling the delivery callback in [takeTask](../../cli/src/task-pickup.js).
The session remains idle, opted in and within quota throughout. Owner
or machine invalidation collapses to one bit. The control checks eligibility
again at delivery. This is an idealized check, not a guarantee that two
separate network requests are atomic.

| Path | Current CLI | Control |
| --- | --- | --- |
| Named | 9 states to a witness | 6 exhausted |
| Pool | 13 states to a witness | 12 exhausted |

* [#665](https://github.com/memrohq/memro/issues/665) — list a named
  assignment, reassign it during the memory read, then deliver. The
  named branch skips the conditional write. In the replay the stored
  owner was codex:other at revision 1 while codex:runner received the task.
* [#666](https://github.com/memrohq/memro/issues/666) — list an open
  task, read it back, add an unfinished prerequisite, assign and deliver.
  The dependency edit leaves revision 0 intact. The PUT succeeds at
  revision 1 with state queued. The CLI still delivers its earlier copy.

The known traces are pinned as negative controls. They fail the Blood
test if they change unexpectedly. After a fix, update the modeled production
path and retain the old behavior as a regression control.

## Optional Go and Node replay

The two overlay tests use the API package's existing test server and
fresh database, a disposable home, real HTTP operations and the CLI's
actual tasksFor and takeTask. The delivery callback only records the
event. No agent starts. On 1fb87b0a49 both assertions requiring no
delivery fail. The existing same-session stale return test passes.

From the repository root with the CLI dependencies installed, Node 24,
Go and a disposable pgvector test cluster configured through
`MEMRO_TEST_DATABASE_URL`, run the following in a POSIX shell. The test
fixture requires permission to create and drop its own temporary database.

```sh
overlay=$(mktemp)
trap 'unlink "$overlay"' EXIT
node -e 'const root = process.cwd()
console.log(JSON.stringify({Replace: {
  [root + "/server/internal/api/blood_assignment_test.go"]:
    root + "/blood/model/replay/assignment_test.go"
}}))' > "$overlay"
MEMRO_REQUIRE_DB_TESTS=1 go test -overlay "$overlay" -count=1 -v \
  -run '^Test(BloodAssignment|StaleTaskReturnCannotUndoPickupBySameSession)$' \
  ./server/internal/api
```
