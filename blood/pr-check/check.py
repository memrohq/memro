# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Read the synthetic merge as data. Run only the trusted Blood checker."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

LIMIT = 4 * 1024 * 1024
RULES = ".memro/rules.md"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def holds(raw, repository, now):
    require(raw and len(raw) <= 49152, "Missing or oversized claim snapshot")
    data = json.loads(raw)
    require(type(data) is dict and data.keys() == {"repository", "as_of", "claims"}
            and data["repository"] == repository, "Invalid snapshot or wrong repository")
    require(type(data["as_of"]) is int and 0 <= now - data["as_of"] <= 300,
            "Stale or future claim snapshot")
    rows = data["claims"]
    require(type(rows) is list, "Invalid claim list")
    for row in rows:
        require(type(row) is dict and row.keys() == {"path", "expires"}
                and type(row["expires"]) is int and 0 < row["expires"] < 2**53,
                "Invalid claim or expiry")
        path = row["path"]
        require(type(path) is str and not re.search(r"[\\\x00-\x1f]", path)
                and not any(part in ("", ".", "..") for part in path.split("/")),
                "Use canonical repository-relative claim paths")
    return rows


def rules(text):
    # Match the edit hook's explicit bans without treating suggested
    # alternatives as forbidden. Arbitrary prose is outside this subset.
    terms = {}
    for line, raw in enumerate(text.splitlines(), 1):
        if not raw.startswith("- "):
            continue
        masked = re.sub(r"`[^`]*`", lambda m: " " * len(m[0]), raw)
        stop = re.search(r"[:;,.(—–]\s*(use|prefer|write|call|import|switch to|try)\b|"
                         r"\s-\s*(use|prefer)\b|\binstead\b|\brather than\b", masked, re.I)
        clause = raw[:stop.start()] if stop else raw
        if not re.search(r"\b(never|don't|do not|avoid|must not|mustn't|stop using|no longer use)\b", clause, re.I):
            continue
        named = re.findall(r"`([^`]+)`", clause)
        if not named:
            named = re.findall(r"\b(?:(?:never|don't|do not|must not|mustn't|no longer)\s+"
                               r"(?:use|import|call|install)|stop using|avoid(?: using)?)\s+"
                               r"([a-z_$@][\w$@/.-]*?)\.?(?=\s*$|[,;:!?)]|\s+(?:in|on|for|when|because|unless)\b)",
                               clause, re.I | re.ASCII)
        for name in named:
            if name.strip():
                terms.setdefault(name.strip(), line)
    require(len(terms) <= 256, "Too many literal bans")
    return terms


def git(repo, *args, limit=LIMIT):
    cmd = ["git", "--literal-pathspecs", *args]
    with subprocess.Popen(cmd, cwd=repo, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        data = child.stdout.read(limit + 1)
        if len(data) > limit:
            child.kill()
            raise ValueError("PR exceeds input bounds")
        require(child.wait() == 0, "Unable to read the requested Git objects")
        return data


def inputs(repo, base, head, merge):
    for sha in (base, head, merge):
        require(re.fullmatch("[0-9a-f]{40}", sha), "Invalid commit ID")
    require(git(repo, "show", "-s", "--format=%P", merge).decode().split() == [base, head],
            "Expected the event's exact two-parent merge")
    entry = git(repo, "ls-tree", base, "--", RULES)
    policy = {}
    if entry:
        require(entry.startswith((b"100644 blob ", b"100755 blob ")), "Rules must be a regular file")
        policy = rules(git(repo, "cat-file", "blob", base + ":" + RULES, limit=65536).decode())
    diff = ("diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color")
    names = git(repo, *diff, "--name-only", "-z", base, merge, "--").split(b"\0")[:-1]
    require(len(names) <= 512, "Too many changed paths")
    changes = []
    budget = LIMIT
    for raw in names:
        name = raw.decode()
        added = []
        if policy and name != RULES:
            patch = git(repo, *diff, "--text", "--unified=0", base, merge, "--", name, limit=budget)
            budget -= len(patch)
            hunk = False
            if b"\0" not in patch:
                for line in patch.split(b"\n"):
                    if line.startswith(b"@@ "):
                        hunk = True
                    elif hunk and line.startswith(b"+"):
                        added.append(line[1:].decode())
        changes.append({"path": name, "added": "\n".join(added)})
    return changes, policy


def run(repo, binary, env):
    require(env["GITHUB_EVENT_NAME"] == "pull_request", "Only pull_request is supported")
    pr = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text())["pull_request"]
    changes, policy = inputs(repo, pr["base"]["sha"], pr["head"]["sha"], env["GITHUB_SHA"])
    now = int(time.time())
    claims = holds(env.get("MEMRO_SNAPSHOT"), env["GITHUB_REPOSITORY"], now)
    payload = json.dumps(dict(now=now, holds=claims, changes=changes, terms=list(policy)),
                         ensure_ascii=False).encode()
    require(len(payload) < LIMIT, "PR input too large")
    result = subprocess.run([binary], input=payload, capture_output=True, check=True, timeout=30)
    hits = json.loads(result.stdout)
    lines = list(policy.values())
    for index, code in hits[:50]:
        # Do not emit workflow commands, source lines, agent names or claim details.
        where = json.dumps(changes[index]["path"]).replace("::", "\\u003a\\u003a").replace("##[", "\\u0023#[")
        reason = f"rule at {RULES} line {lines[code-1]}" if code else "active claim overlap"
        print(f"Memro {where} — {reason}")
    print(f"Memro checked {len(changes)} paths and {len(lines)} literal bans, {len(hits)} findings")
    return int(bool(hits))


if __name__ == "__main__":
    try:
        sys.exit(run(sys.argv[1], sys.argv[2], os.environ))
    except (KeyError, IndexError, TypeError, ValueError, OSError, subprocess.SubprocessError) as error:
        # No raw input, exception context or captured Git output in runner logs.
        message = str(error) if type(error) is ValueError else "Invalid input or checker failure"
        print("Memro check incomplete — " + message, file=sys.stderr)
        sys.exit(2)
