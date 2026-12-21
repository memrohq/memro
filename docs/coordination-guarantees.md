# Coordination guarantees

What a team can rely on when its agents coordinate through Memro, and how
each is checked. A guarantee is "met" only with a test that would fail
without it.

| Guarantee | What you can trust | Status | Checked by |
|---|---|---|---|
| Claim safety | Two machines can't both acquire the same exclusive resource; an offline machine never grants one (ADR 0047) | Met for cloud claims; one-transaction check pending (marked shortcut) | `TestClaimModes`, server lease tests |
| Integration safety | `main` is never moved to an untested candidate, or to one tested on a different base (ADR 0047 §6) | Met when a test command is configured | `land.test.js` (combined result, gate from main checkout, main moved, retry) |
| Coordination visibility | Agents hear about relevant changes from other machines and teammates: overlapping changes, plans, and a stale base | Met for line-level overlap; function-level pending | `conflicts.test.js`, `plan.test.js`, `TestTenMembersShareOneProject` |
| Team isolation | A teammate's memory is shared only as the owner's policy says; profile memories and memories saved before joining never are; removal stops access | Met | `team_spaces_integration_test.go` |
| Resource safety | Agent output and logs can't grow without bounds (ADR 0046 Phase 1) | Partly: hook log capped and rate-limited; runtime buffers pending | `home.test.js`, Phase 1 |
| Agent lifecycle | A crashed daemon doesn't silently duplicate work (ADR 0046) | Not yet | Phase 2 |
| Recovery | An interrupted task has an observable, recoverable state (ADR 0046) | Not yet | Phase 2 |
