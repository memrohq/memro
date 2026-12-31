# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Run on a Linux Dock host. Each batch has a fresh HOME and new gVisor workspaces."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import uuid

root = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser()
parser.add_argument("--dock", required=True, type=Path)
parser.add_argument("--binary", required=True, type=Path)
parser.add_argument("--count", type=int, default=10)
parser.add_argument("--batch", type=int, default=10)
parser.add_argument("--blood-first", action="store_true")
args = parser.parse_args()
if not 1 <= args.batch <= args.count <= 100:
    parser.error("require 1 <= batch <= count <= 100")

def guard():
    free = int(next(line for line in Path("/proc/meminfo").read_text().splitlines() if line.startswith("MemAvailable:")).split()[1])
    if (root/"abort-benchmark").exists():
        raise RuntimeError("benchmark stop requested")
    if free < 900 * 1024 or shutil.disk_usage("/").free < 2 * 1024**3:
        raise RuntimeError("VM below 900 MiB available memory or 2 GiB free disk")

def batch(start, size):
    with tempfile.TemporaryDirectory(prefix="dock-ram-") as tmp:
        env = dict(HOME=tmp, PATH=os.environ["PATH"])
        def run(*cmd):
            return subprocess.check_output(cmd, text=True, env=env, timeout=60).strip()
        def dock(*cmd):
            return run(args.dock, *cmd)
        names = []
        try:
            for _ in range(size):
                guard()
                name = "br-" + uuid.uuid4().hex[:10]
                names.append(name)
                dock("create", name, "--memory", "320m")
                container = f"dock-local-{os.getuid()}-{name}"
                info = json.loads(run("docker", "inspect", container))[0]
                config = info["HostConfig"]
                assert config["Runtime"] == "runsc" and config["NetworkMode"] == "none" and not config["PortBindings"]
                guest = Path(tmp)/".local/share/dock/w"/name/"workspace"
                assert guest.is_dir()
                shutil.copytree(root/"cli/src", guest/"cli/src")
                shutil.copyfile(root/"cli/package.json", guest/"cli/package.json")
                (guest/"blood/dock").mkdir(parents=True)
                shutil.copyfile(root/"blood/dock/start.mjs", guest/"blood/dock/start.mjs")
                (guest/".memro/bin").mkdir(parents=True)
                (guest/".memro/credentials.json").write_text('{"mode":"local"}')
                shutil.copy2(args.binary, guest/".memro/bin/memro-blood")
            for engine in (("blood", "node") if args.blood_first else ("node", "blood")):
                pids = []
                for name in names:
                    guard()
                    flags = ["--fast"] if engine == "blood" else []
                    out = json.loads(dock("-w", name, "run", "node", "blood/dock/start.mjs", *flags))
                    if out["engine"] != engine:
                        raise RuntimeError("fallback recorded, aborting comparison")
                    pids.append(out["pid"])
                time.sleep(1)
                rss = []
                for name, pid in zip(names, pids):
                    guard()
                    status = dock("-w", name, "run", "cat", f"/proc/{pid}/status")
                    rss.append(int(next(line for line in status.splitlines() if line.startswith("VmRSS:")).split()[1]))
                print(json.dumps(dict(offset=start, concurrent=len(names), engine=engine, rss_kib=rss)), flush=True)
        finally:
            for name in reversed(names):
                subprocess.run([args.dock, "stop", name], env=env, stdout=subprocess.DEVNULL, check=False, timeout=30)

for start in range(0, args.count, args.batch):
    batch(start, min(args.batch, args.count-start))
