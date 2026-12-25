#!/usr/bin/env python3
# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Exercise the merged dispatcher CLI, memrod and API against real Postgres.

Requires MEMRO_TEST_DATABASE_URL, Go, Node, psql and git. The only fake is an
agent process selected explicitly with MEMROD_FAKE_AGENT; server and CLI calls
always go through the real HTTP API.

Run from the repository root with:
    MEMRO_TEST_DATABASE_URL=postgres://... bench/coordination/dispatcher_e2e.py
The run writes its scenario table to stdout and a JSON report under
bench/runs/dispatcher-e2e/ (override with --json).
"""

import argparse
from email.utils import parsedate_to_datetime
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "cli" / "bin" / "memro.js"
FAKE_AGENT = ROOT / "bench" / "coordination" / "fake_dispatch_agent.py"
CLI_TIMEOUT_SECONDS = 120
DISPATCH_TIMEOUT_SECONDS = 120


def command(*args, cwd, env=None, timeout=60, check=True):
    result = subprocess.run(args, cwd=cwd, env=env, text=True, capture_output=True, timeout=timeout)
    if check and result.returncode != 0:
        raise RuntimeError(f"{args[0]} exited {result.returncode}:\n{result.stdout}\n{result.stderr}")
    return result


def free_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def signal_process_group(process, sig):
    try:
        if os.name == "posix":
            os.killpg(process.pid, sig)
        elif process.poll() is None:
            process.send_signal(sig)
    except ProcessLookupError:
        pass


def api_call(base, method, route, token, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    headers = {"Authorization": f"Bearer {token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    request = Request(base + route, data=data, headers=headers, method=method)
    delay = 1.0
    while True:
        try:
            with urlopen(request, timeout=15) as response:
                raw = response.read()
            return json.loads(raw) if raw else None
        except HTTPError as error:
            detail = error.read().decode("utf-8", "replace")
            if error.code != 429:
                raise RuntimeError(f"{method} {route}: HTTP {error.code}: {detail}") from error
            retry_after = error.headers.get("Retry-After", "")
            try:
                wait = max(1.0, float(retry_after))
            except ValueError:
                try:
                    wait = max(1.0, parsedate_to_datetime(retry_after).timestamp() - time.time())
                except (TypeError, ValueError, OverflowError):
                    wait = delay
            time.sleep(wait)
            delay = min(delay * 2, 30.0)
        except URLError as error:
            raise RuntimeError(f"{method} {route}: {error}") from error


class DispatcherE2E:
    def __init__(self, database_url):
        self.database_url = database_url
        self.run_id = uuid.uuid4().hex[:10]
        self.temp = tempfile.TemporaryDirectory(prefix="memro-dispatch-e2e-")
        self.home = Path(self.temp.name)
        self.state = self.home / "fake-agent-state"
        self.state.mkdir()
        self.api = ""
        self.api_key = ""
        self.human_session = ""
        self.server = None
        self.server_lines = []
        self.server_lines_lock = threading.Lock()
        self.memrod = self.home / "memrod"
        self.results = []
        self.dispatch_logs = []
        self.bin_dir = self.home / "bin"
        self.bin_dir.mkdir()
        memro_shim = self.bin_dir / "memro"
        memro_shim.write_text(
            "#!/bin/sh\nexec node \"" + str(CLI) + "\" \"$@\"\n",
            encoding="utf-8",
        )
        memro_shim.chmod(0o755)

    def _read_server(self):
        assert self.server is not None and self.server.stdout is not None
        for line in self.server.stdout:
            with self.server_lines_lock:
                self.server_lines.append(line.rstrip())

    def start_server(self):
        port = free_port()
        env = os.environ.copy()
        env.update({
            "DATABASE_URL": self.database_url,
            "PORT": str(port),
            "BASE_URL": f"http://127.0.0.1:{port}",
            "DEV_LOG_OTP": "true",
            "MIGRATE_ON_STARTUP": "true",
        })
        self.api = f"http://127.0.0.1:{port}"
        self.server = subprocess.Popen(
            ["go", "run", "./server/cmd/memro-api"], cwd=ROOT, env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
            start_new_session=(os.name == "posix"),
        )
        threading.Thread(target=self._read_server, daemon=True).start()
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            if self.server.poll() is not None:
                raise RuntimeError("server exited during startup:\n" + self.server_log())
            try:
                with urlopen(self.api + "/health", timeout=2) as response:
                    if response.status == 200:
                        return
            except (OSError, URLError):
                time.sleep(0.2)
        raise TimeoutError("server did not become healthy:\n" + self.server_log())

    def server_log(self):
        with self.server_lines_lock:
            return "\n".join(self.server_lines[-80:])

    def bootstrap_user(self):
        email = f"dispatcher-e2e-{self.run_id}@example.test"
        api_call(self.api, "POST", "/auth/login", "", {"email": email})
        code = None
        deadline = time.monotonic() + 10
        while code is None and time.monotonic() < deadline:
            with self.server_lines_lock:
                lines = list(self.server_lines)
            for line in reversed(lines):
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if row.get("email") == email and row.get("code"):
                    code = row["code"]
                    break
            time.sleep(0.05)
        if not code:
            raise RuntimeError("server did not log the one-time code for the test user")
        session = api_call(self.api, "POST", "/auth/verify", "", {"email": email, "code": code})
        self.human_session = session["token"]
        key = api_call(self.api, "POST", "/api-keys", self.human_session, {"name": "dispatcher e2e"})
        self.api_key = key["key"]
        who = api_call(self.api, "GET", "/auth/whoami", self.api_key)
        if who.get("auth") != "api_key" or not who.get("agent_id"):
            raise RuntimeError(f"agent API key bootstrap failed: {who}")

    def base_env(self, *, mode="edit", machine="e2e-worker"):
        env = os.environ.copy()
        env.update({
            "HOME": str(self.home),
            "MEMRO_HOME": str(self.home),
            "MEMRO_API_URL": self.api,
            "MEMRO_API_KEY": self.api_key,
            "MEMRO_HUMAN_SESSION_TOKEN": self.human_session,
            "MEMROD_FAKE_AGENT": str(FAKE_AGENT),
            "MEMROD_FAKE_AGENT_KIND": "claude",
            "MEMROD_MAX_AGENTS": "4",
            "MEMROD_FAKE_AGENT_MODE": mode,
            "MEMRO_FAKE_STATE_DIR": str(self.state),
            "MEMROD_MACHINE": machine,
            "PATH": str(self.bin_dir) + os.pathsep + env.get("PATH", ""),
        })
        return env

    def build_memrod(self):
        command("go", "build", "-o", str(self.memrod), ".", cwd=ROOT / "memrod", timeout=180)

    def scratch_repo(self, label):
        repo = self.home / f"repo-{label}-{uuid.uuid4().hex[:6]}"
        repo.mkdir()
        repo_name = repo.name
        command("git", "init", "-q", "-b", "main", cwd=repo)
        (repo / ".memro").mkdir()
        (repo / ".memro" / "land-test").write_text(
            "git diff --quiet HEAD^ HEAD && exit 1 || exit 0\n", encoding="utf-8",
        )
        (repo / "README.md").write_text("dispatcher e2e base\n", encoding="utf-8")
        command("git", "add", "-A", cwd=repo)
        command("git", "-c", "user.name=e2e", "-c", "user.email=e2e@example.test", "commit", "-qm", "fixture base", cwd=repo)
        base = command("git", "rev-parse", "HEAD", cwd=repo).stdout.strip()
        bare = self.home / f"{repo_name}.git"
        command("git", "init", "--bare", "-q", "-b", "main", str(bare), cwd=self.home)
        command("git", "remote", "add", "origin", str(bare), cwd=repo)
        command("git", "push", "-q", "-u", "origin", "main", cwd=repo)
        command("git", "remote", "set-head", "origin", "main", cwd=repo)
        return repo, repo_name, base

    def cli(self, repo, *args, timeout=CLI_TIMEOUT_SECONDS, human=False):
        env = self.base_env()
        if human:
            env["MEMRO_API_KEY"] = self.human_session
        result = command("node", str(CLI), *args, cwd=repo, env=env, timeout=timeout)
        try:
            return json.loads(result.stdout)
        except json.JSONDecodeError as error:
            raise RuntimeError(f"CLI did not return JSON: {result.stdout}\n{result.stderr}") from error

    def add_task(self, repo, repo_name, base, title, brief, *, after=None, max_attempts=1, human=False):
        if max_attempts == 1:
            args = ["task", "add", title, "--repo", repo_name, "--brief", brief,
                    "--assign", "any:claude", "--requires-tool", "claude", "--review", "human"]
            if base:
                args += ["--base", base]
            if after:
                args += ["--after", after]
            task = self.cli(repo, *args, human=human)
        else:
            body = {
                "repo": repo_name, "base": base, "title": title, "brief": brief,
                "after": [after] if after else [], "assignee": "any:claude", "review": "human",
                "requires": {"tool": "claude", "repos": None, "can_commit": None},
                "retry_policy": {"max_attempts": max_attempts, "on": []},
            }
            task = api_call(self.api, "POST", "/coordination/tasks", self.api_key, body)
        return task

    def get_task(self, task_id):
        return api_call(self.api, "GET", f"/coordination/tasks/{task_id}", self.api_key)

    def get_events(self, task_id):
        return api_call(self.api, "GET", f"/coordination/tasks/{task_id}/events", self.api_key)["events"]

    def wait_state(self, task_id, states, timeout=35):
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            last = self.get_task(task_id)
            if last["state"] in states:
                return last
            time.sleep(1.5)
        raise TimeoutError(f"task {task_id} stayed {last and last['state']}; wanted {states}")

    def dispatch(self, repo, *, mode="edit", machine="e2e-worker", timeout=DISPATCH_TIMEOUT_SECONDS, popen=False):
        env = self.base_env(mode=mode, machine=machine)
        process = subprocess.Popen([str(self.memrod), "dispatch", "--once"], cwd=repo,
                                   env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   text=True, start_new_session=(os.name == "posix"))
        if popen:
            return process
        try:
            output, _ = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            signal_process_group(process, signal.SIGKILL)
            output, _ = process.communicate()
            self.dispatch_logs.append(output)
            raise TimeoutError(f"memrod dispatch timed out:\n{output}")
        self.dispatch_logs.append(output)
        if process.returncode != 0:
            raise RuntimeError(f"memrod dispatch exited {process.returncode}:\n{output}")
        return output

    def expire_attempt(self, attempt_id):
        if not attempt_id.replace("_", "").isalnum():
            raise RuntimeError(f"unexpected attempt id {attempt_id!r}")
        sql = ("UPDATE coordination_task_attempts SET lease_expires_at=NOW()-INTERVAL '1 second' "
               f"WHERE id='{attempt_id}'")
        command("psql", self.database_url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", sql,
                cwd=ROOT, timeout=20)

    def record(self, name, run):
        start = time.monotonic()
        self.dispatch_logs.clear()
        try:
            detail = run()
            self.results.append({"scenario": name, "status": "pass", "detail": str(detail),
                                 "seconds": round(time.monotonic() - start, 2)})
        except Exception as error:
            detail = str(error)
            logs = [output for output in self.dispatch_logs if output.strip()]
            if logs:
                detail += "\nmemrod dispatch output:\n" + "\n--- dispatch ---\n".join(logs)
            self.results.append({"scenario": name, "status": "fail", "detail": detail,
                                 "seconds": round(time.monotonic() - start, 2)})

    def scenario_dependency_land(self):
        repo, repo_name, base = self.scratch_repo("ordered")
        task_a = self.add_task(repo, repo_name, None, "E2E task A", "Write task A output.", human=True)
        task_b = self.add_task(repo, repo_name, None, "E2E task B", "Write task B output.", after=task_a["id"], human=True)
        self.dispatch(repo, machine="ordered-worker")
        a = self.wait_state(task_a["id"], {"review_required"})
        b = self.get_task(task_b["id"])
        a_events = self.get_events(task_a["id"])
        event_types = [event["type"] for event in a_events]
        if ("claimed" not in event_types or "tests_passed" not in event_types
                or not any(e.get("to") == "running" for e in a_events)
                or a["state"] != "review_required"):
            raise AssertionError(f"task A lifecycle events were incomplete: {a_events}")
        verification = a["result"].get("verification", {})
        if verification.get("tests", {}).get("status") != "passed" or not verification.get("tests", {}).get("command"):
            raise AssertionError(f"task A lacks real verification: {verification}")
        if b["state"] != "queued":
            raise AssertionError(f"task B started before A landed: {b['state']}")
        self.cli(repo, "task", "approve", task_a["id"], "verified by e2e", human=True)
        self.dispatch(repo, machine="ordered-worker")
        a = self.get_task(task_a["id"])
        b = self.get_task(task_b["id"])
        main = command("git", "rev-parse", "HEAD", cwd=repo).stdout.strip()
        if a["state"] != "completed" or a["result"].get("commit") != main:
            raise AssertionError(f"A did not land on main: {a['state']} / {main}")
        if b["state"] != "review_required" or b["base"] != main:
            raise AssertionError(f"B did not run from A's landed base: {b['state']} / {b.get('base')}")
        if b["result"].get("verification", {}).get("base") != main:
            raise AssertionError("B verification did not use A's landed commit as its base")
        return "A approved and landed; B started from A's main_commit"

    def scenario_concurrent_claim(self):
        repo, repo_name, base = self.scratch_repo("race")
        task = self.add_task(repo, repo_name, base, "Concurrent claim", "Only one worker may run.")
        workers = [self.dispatch(repo, mode="race", machine=f"race-worker-{i}", popen=True) for i in (1, 2)]
        outputs = []
        for worker in workers:
            try:
                output, _ = worker.communicate(timeout=DISPATCH_TIMEOUT_SECONDS)
            except subprocess.TimeoutExpired:
                for proc in workers:
                    if proc.poll() is None:
                        signal_process_group(proc, signal.SIGKILL)
                outputs = []
                for proc in workers:
                    output, _ = proc.communicate()
                    self.dispatch_logs.append(output)
                    outputs.append((proc.returncode, output))
                raise TimeoutError(f"concurrent dispatch workers did not finish: {outputs}")
            outputs.append((worker.returncode, output))
            self.dispatch_logs.append(output)
        current = self.wait_state(task["id"], {"review_required"})
        events = self.get_events(task["id"])
        claims = [event for event in events if event["type"] == "claimed"]
        marker = (self.state / f"{task['id']}.started").read_text(encoding="utf-8")
        if len(claims) != 1 or "duplicate" in marker or current["state"] != "review_required":
            raise AssertionError(f"claim race ran more than once: claims={claims}, marker={marker}, outputs={outputs}")
        return "two workers raced; one claim and one fake-agent run"

    def scenario_crash_recovery(self):
        repo, repo_name, base = self.scratch_repo("crash")
        task = self.add_task(repo, repo_name, base, "Crash recovery", "Wait until the worker is killed.", max_attempts=2)
        process = self.dispatch(repo, mode="hang", machine="crash-worker", popen=True)
        try:
            current = self.wait_state(task["id"], {"running"}, timeout=25)
            marker = self.state / f"{task['id']}.started"
            deadline = time.monotonic() + 10
            while not marker.exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            if not marker.exists():
                raise TimeoutError("fake worker did not start its blocking script")
            signal_process_group(process, signal.SIGKILL)
            process.wait(timeout=5)
            self.expire_attempt(current["attempt"]["attempt_id"])
            expired = self.get_task(task["id"])
            if expired["state"] != "needs_attention":
                raise AssertionError(f"expired worker state is {expired['state']}, not needs_attention")
            gap = [event for event in self.get_events(task["id"]) if event["type"] == "heartbeat_gap"]
            if not gap:
                raise AssertionError("lease expiry did not write a heartbeat_gap event")
            self.cli(repo, "task", "recover", task["id"], "--action", "retry",
                     "--attempt-id", current["attempt"]["attempt_id"], "--note", "e2e retry after worker crash")
            ready = self.get_task(task["id"])
            if ready["state"] != "ready":
                raise AssertionError(f"retry recovery returned {ready['state']}")
            self.dispatch(repo, mode="edit", machine="crash-worker")
            recovered = self.wait_state(task["id"], {"review_required"})
            if recovered["attempt"]["attempt_id"] == current["attempt"]["attempt_id"]:
                raise AssertionError("retry reused the expired attempt instead of fencing it")
            return "crash expired to needs_attention; human retry created a new attempt"
        finally:
            if process.poll() is None:
                signal_process_group(process, signal.SIGKILL)
                process.wait(timeout=5)
            output, _ = process.communicate()
            self.dispatch_logs.append(output)

    def scenario_failed_dependency(self):
        repo, repo_name, base = self.scratch_repo("failed-dependency")
        parent = self.add_task(repo, repo_name, base, "Failing dependency", "The fake agent exits nonzero.")
        child = self.add_task(repo, repo_name, base, "Blocked dependent", "Must never start.", after=parent["id"])
        self.dispatch(repo, mode="fail", machine="failed-dependency-worker")
        failed = self.get_task(parent["id"])
        blocked = self.get_task(child["id"])
        child_claims = [event for event in self.get_events(child["id"]) if event["type"] == "claimed"]
        if failed["state"] != "failed" or blocked["state"] != "blocked" or child_claims:
            raise AssertionError(f"failed dependency outcome: parent={failed['state']}, child={blocked['state']}, claims={child_claims}")
        return "failed parent blocked its dependent; dependent was never claimed"

    def scenario_empty_diff(self):
        repo, repo_name, base = self.scratch_repo("empty-diff")
        task = self.add_task(repo, repo_name, base, "Empty diff verification", "The fake agent reports completion without changing files.", max_attempts=2)
        self.dispatch(repo, mode="empty", machine="empty-diff-worker")
        current = self.wait_state(task["id"], {"needs_attention"})
        events = self.get_events(task["id"])
        failed = [event for event in events if event["type"] == "verification_failed"]
        transitions = [event.get("to") for event in failed]
        if "running" not in transitions or "needs_attention" not in transitions:
            raise AssertionError(f"empty diff did not return to running and then exhaust retry limit: {failed}")
        if current["state"] != "needs_attention":
            raise AssertionError(f"task after empty-diff retry limit is {current['state']}")
        return "empty diff returned to running, then reached needs_attention past max_attempts"

    def stop_server(self):
        if self.server is not None and self.server.poll() is None:
            signal_process_group(self.server, signal.SIGTERM)
            try:
                self.server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                signal_process_group(self.server, signal.SIGKILL)
                self.server.wait(timeout=5)

    def close(self):
        self.stop_server()
        self.temp.cleanup()


def print_results(results):
    width = max([8] + [len(row["scenario"]) for row in results])
    print(f"{'scenario'.ljust(width)} | result | seconds | detail")
    print(f"{'-' * width}-+--------+---------+-------")
    for row in results:
        print(f"{row['scenario'].ljust(width)} | {row['status'].upper():6} | {row['seconds']:7.2f} | {row['detail']}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", dest="json_path", help="output path (default: bench/runs/dispatcher-e2e/<run>.json)")
    args = parser.parse_args()
    database_url = os.environ.get("MEMRO_TEST_DATABASE_URL")
    if not database_url:
        parser.error("MEMRO_TEST_DATABASE_URL is required; the harness only starts against the test database")
    if shutil.which("psql") is None:
        parser.error("psql is required to expire the crashed worker's lease in the test database")

    harness = DispatcherE2E(database_url)
    try:
        try:
            harness.build_memrod()
            harness.start_server()
            harness.bootstrap_user()
            harness.record("ordered land and dependency base", harness.scenario_dependency_land)
            harness.record("concurrent claim", harness.scenario_concurrent_claim)
            harness.record("crash, expiry and retry", harness.scenario_crash_recovery)
            harness.record("failed dependency blocks", harness.scenario_failed_dependency)
            harness.record("empty diff verification", harness.scenario_empty_diff)
        except Exception as error:
            harness.results.append({"scenario": "bootstrap", "status": "fail", "detail": str(error), "seconds": 0})
        print_results(harness.results)
        output = Path(args.json_path) if args.json_path else ROOT / "bench" / "runs" / "dispatcher-e2e" / f"{harness.run_id}.json"
        if not output.is_absolute():
            output = ROOT / output
        output.parent.mkdir(parents=True, exist_ok=True)
        payload = {"run_id": harness.run_id, "results": harness.results,
                   "passed": sum(row["status"] == "pass" for row in harness.results),
                   "failed": sum(row["status"] == "fail" for row in harness.results)}
        output.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        print(f"JSON: {output}")
        return 1 if payload["failed"] else 0
    finally:
        harness.close()


if __name__ == "__main__":
    raise SystemExit(main())
