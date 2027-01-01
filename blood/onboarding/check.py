# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Time the interactive client, including setup, without installing anything."""
import json
import os
from pathlib import Path
import platform
import queue
import shutil
import sqlite3
from contextlib import closing
import subprocess
import sys
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[2]
ENGINE = sys.argv[1]
if ENGINE == "node":
    command = [shutil.which("node"), str(ROOT / "cli/bin/memro.js")]
    setup = ["offline", "--yes", "--client", "claude-code,codex"]
elif ENGINE == "blood":
    command = [str(Path(sys.argv[2]).resolve(strict=True))]
    setup = ["--init"]
else:
    raise SystemExit("expected node or blood")


def read(file):
    return json.loads(file.read_text(encoding="utf8"))


def trial(home, cancel):
    empty = home / "empty"
    empty.mkdir()
    env = {k: str(home) for k in ("HOME", "USERPROFILE", "MEMRO_HOME", "TMPDIR", "TMP", "TEMP",
                                  "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "CODEX_HOME")}
    env.update(PATH=str(empty), MEMRO_LOCAL_PORT="0", MEMRO_KEYCHAIN="off", MEMRO_DISABLE_AUTO_UPDATE="1")
    for k in ("SystemRoot", "WINDIR"):
        if k in os.environ:
            env[k] = os.environ[k]
    report = dict(engine=ENGINE, os=platform.system(), case="quit" if cancel else "complete",
                  reached_ms={}, drop_off="setup")
    start = time.monotonic()

    def stage(name, following):
        report["reached_ms"][name] = round((time.monotonic()-start)*1000)
        report["drop_off"] = following

    proc = None
    try:
        installed = subprocess.run(command + setup, cwd=home, env=env, timeout=25, check=True,
                                   capture_output=True, encoding="utf8")
        if ENGINE == "node":
            assert "Configuration verified" in installed.stdout and "Local demo" not in installed.stdout, installed.stdout
        else:
            assert "memro-blood tour" in installed.stdout
        profile = home / ".memro"
        saved = (profile / "local.json").read_bytes()
        stage("setup", "choice")
        proc = subprocess.Popen(command + ["tour"], cwd=home, env=env, encoding="utf8",
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        output = queue.Queue()

        def lines():
            for line in proc.stdout:
                output.put(line)
            output.put(None)

        threading.Thread(target=lines, daemon=True).start()

        def expect(marker):
            while True:
                line = output.get(timeout=max(0.01, 60-(time.monotonic()-start)))
                if line is None:
                    raise AssertionError("tour stopped before "+marker)
                if marker == "Editor recalled" and "2/4" in line:
                    raise AssertionError("edit was proposed before recall")
                if marker in line:
                    return line

        def answer(text):
            proc.stdin.write(text+"\n")
            proc.stdin.flush()

        expect("Choose a rule")
        stage("choice", "rule")
        keyword = "const" if cancel else "let"
        answer("" if cancel else keyword)
        assert "`"+keyword+"`" in expect("1/4")
        stage("rule", "recall")
        decision = "The sample cart starts with 2 items."
        assert decision in expect("Editor recalled")
        stage("recall", "applied")
        proposed = keyword+" total = 2;"
        assert proposed in expect("2/4")
        stage("applied", "wait")
        expect("3/4")
        expect("Press Enter to hand off")
        stage("wait", "resume")
        # Observe the live coordinator and the actual file independently of
        # the tour's transcript. Keep the prompt open while the edit waits.
        [scratch] = list(home.glob("memro-tour-*"))
        config = read(scratch / ".memro/local.json")
        assert 1024 <= config["port"] <= 65535 and config["port"] != 47817
        assert config.get("engine", "node") == ENGINE
        state = scratch / ".memro/local-state.json"
        # Check the saved project decision independently of terminal output.
        db = scratch / ".memro/local-memory.sqlite"
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
            records = [json.loads(row[0]) for row in conn.execute("SELECT record FROM notes WHERE exported=0")]
        assert any(row.get("project_id") == "shop" and row.get("content") == decision
                   and row.get("saved_by") == "planner:11111111" for row in records)
        sample = scratch / "shop/cart.js"
        rules = (scratch / "shop/.memro/rules.md").read_text(encoding="utf8")
        assert "Never use `var`, use `"+keyword+"` instead." in rules
        for _ in range(2):
            claim, = [r for r in read(state)["leases"] if r["resource"].endswith("/cart.js")]
            assert claim["session"] == "planner:11111111" and claim["id"]
            assert sample.read_bytes() == b"// Cart\n"
            time.sleep(0.1)
        if cancel:
            answer("q")
            expect("Tour stopped")
            report["intentional_exit"] = True
        else:
            answer("")
            assert proposed in expect("4/4")
            expect("Handoff complete")
            expect("Press Enter to remove")
            assert sample.read_bytes() == ("// Cart\n"+proposed+"\n").encode()
            final = read(state)
            assert not any(r["resource"].endswith("/cart.js") for r in final["leases"])
            assert not final["handoffs"]
            stage("resume", "cleanup")
            answer("")
        assert proc.wait(timeout=10) == 0
        assert not scratch.exists() and (profile / "local.json").read_bytes() == saved
        assert not (home / "cart.js").exists()
        elapsed = time.monotonic()-start
        report["total_ms"] = round(1000*elapsed)
        assert elapsed < 60
        if not cancel:
            report["drop_off"] = None
        report["passed"] = True
    finally:
        if proc and proc.poll() is None:
            proc.stdin.close()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        print(json.dumps(report), flush=True)


for quit_at_wait in (False, True):
    with tempfile.TemporaryDirectory(prefix="onboard-") as temp:
        trial(Path(temp).resolve(), quit_at_wait)
