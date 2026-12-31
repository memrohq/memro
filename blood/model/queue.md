# Queue rehearsal correctness

Run `blood --frozen test -k queue --show-output` in this package with the
pinned verify dependency. The check runs in the existing Blood CI job,
including changes to the planner, replay and verification files.

Three PRs give nine possible directed edges, including self-dependencies.
The model explores all 512 graphs, all ready choices and both outcomes
for each candidate. It exhausts **1,258 states** across the graphs.
Each row can be ordered once, after its hard prerequisites. A cycle has
no first eligible member. A failed row can be ordered but cannot enter
the cumulative rehearsal tree. Every applied row must have every parent
in that tree. Arbitrary choices among ready rows cover soft tie-breaks.

A deliberately weakened control uses the ordered set for admission.
It fails when PR 1 fails and its child PR 2 would otherwise pass.
The real queue at draft #632, commit b00fb22f, rejects that outcome.
`orderPRs` in cli/src/task-queue.js tracks scheduled parents.
`rehearse` in cli/src/queue-check.js and `replayQueue` in
cli/src/queue-replay.js check the separate applied set.

## Replay against the draft

From the repository root, pass the path to a checkout containing the
draft as the argument to `node blood/model/replay/queue.mjs`. Once the
planner is on main the argument is optional. The replay independently
checks all graphs using DFS, including cycle descendants, then exercises
a missing parent, a waiting child and an independent PR in a temporary
Git repository. No Docker, network, publication or changes to the input
checkout are needed. Both checks passed on b00fb22f.

This bound starts after translating PR and task metadata into edges.
It covers dependency admission. Git content conflict resolution, image
execution and approval policies are outside it.
