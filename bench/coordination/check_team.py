#!/usr/bin/env python3
# Copyright 2027 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Check one uncached go test -json team run. See reliability.md."""

import json
import sys

PACKAGE = "github.com/memrohq/memro/team"
ENGINES = ("Node", "Blood")
SIZES = (5, 10, 16)
REQUIRED = {
    "TestPairCheckpointFailure/before_write",
    "TestPairCheckpointFailure/unknown_commit",
    "TestJoinRetriesWithOriginalIdentity",
    "TestRevocationAndExpiryDropWorkingState",
    "TestOfflineCheckpointAndProjectIsolation",
    "TestBoardStorageFailureStopsNewOperations",
    "TestBoardWriterCrashRecovery",
    "TestPairCrashBeforeReply",
}
WAVES = {f"TestConcurrentTeams{engine}/{n}-devices": (engine, n)
         for engine in ENGINES for n in SIZES}


def check(events):
    required = REQUIRED | set(WAVES) | {f"TestTickets{engine}" for engine in ENGINES}
    pending, passed, observations = set(), set(), {}
    started = finished = False
    for event in events:
        if not isinstance(event, dict) or event.get("Package") != PACKAGE or finished:
            raise ValueError("expected one team package run")
        action = event.get("Action")
        name = event.get("Test", "")
        if action == "start" and not started:
            started = True
        elif not started or action in {"start", "fail", "skip"}:
            raise ValueError(f"unexpected {action} for {name or PACKAGE}")
        elif action == "run":
            if name in pending or name in passed:
                raise ValueError(f"duplicate test {name}")
            pending.add(name)
        elif action == "pass":
            if not name:
                finished = True
            elif name in pending:
                pending.remove(name)
                passed.add(name)
            else:
                raise ValueError(f"missing start for {name}")
        elif action == "output" and name in WAVES:
            line = event["Output"].strip()
            if "independent grants=" not in line:
                continue
            engine, n = WAVES[name]
            expected = (f"independent grants={n}/{n}, overlapping grants=1/{n}, "
                        f"blocked={n-1}/{n-1}, stale releases accepted=0/1")
            counts = line.rsplit(": ", 1)[-1]
            if name not in pending or name in observations or counts != expected:
                raise ValueError(f"inconsistent claim counts for {name}")
            observations[name] = {"engine": engine, "devices": n, "counts": counts}
    if not finished or pending:
        raise ValueError("incomplete team run")
    missing = (required - passed) | (set(WAVES) - observations.keys())
    if missing:
        raise ValueError("missing evidence for " + ", ".join(sorted(missing)))
    return {"scope": "single-host loopback", "waves": [observations[k] for k in WAVES]}


if __name__ == "__main__":
    try:
        print(json.dumps(check(map(json.loads, sys.stdin.buffer)), indent=2))
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        sys.exit(f"Team evidence rejected: {error}")
