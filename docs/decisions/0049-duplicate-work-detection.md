# ADR 0049: Duplicate work detection

## Context

ADR 0047 makes coordination advisory-first: agents can proceed after a warning.
ADR 0048 adds durable tasks, but task prompts do not identify the files they
expect to touch. Agents on separate machines can therefore accept the same
work without a shared signal.

## Decision

Tasks may store repo-relative paths. On request, the server compares a task's
title and paths with non-terminal tasks and active agent claims and intents in
the same repository and account/team scope. Path overlap uses folder-aware
prefixes; title overlap uses Jaccard similarity over filtered word sets.
Potential duplicates are returned to the caller. Creating a duplicate returns
HTTP 409 unless the caller explicitly sets `allow_duplicate`; this override
does not suppress the overlap report.

## Consequences

Coordinators can check for overlapping work before enqueueing it, including
work reported by agents on other machines. The check is advisory and can miss
work that has not been reported or paths that were not declared. Humans and
agents can always accept an overlap explicitly.
