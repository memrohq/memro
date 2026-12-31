# Experimental Memro in Dock

[Roadmap #659, step 2](https://github.com/memrohq/memro/issues/659). The launcher runs inside a Linux gVisor workspace. It uses only the guest's offline profile, starts Node by default and checks the coordinator's nonce proof. With `--fast` it selects the SQLite Blood coordinator through the same verified backup and writer lock as the CLI. Blood offers keyword search only. Use Node for search by meaning. A missing binary or an unsuccessful start falls back to Node under that lock.

## Try it

Use a checkout in the guest, with an offline connection and no host profile mounts. Build the matching Linux executable as described in [the Blood instructions](../README.md) and install it as `/workspace/.memro/bin/memro-blood` in the guest. Do not copy a host credential or database. Run from the checkout inside the workspace.

```sh
node blood/dock/start.mjs --fast
node blood/dock/start.mjs       # return to Node
```

The launcher prints only the engine and PID. Repeating a start for a healthy selected engine reuses that process. No host port is published. For a missing binary, check stderr for the fallback reason.

## Idle RSS on 31 December 2026

Each sample is the steady guest process VmRSS from /proc after startup, in MiB. All workspaces in each row ran concurrently. The [raw measurements](results.jsonl) use KiB. Summing process RSS counts shared pages repeatedly, so the sums do not represent host or VM memory use. These measurements exclude the workspace runtime, agents and real workload. No paid model calls were made.

| Workspaces | Node median | Blood median | Node sum | Blood sum |
|---:|---:|---:|---:|---:|
| 10 | 139.40 | 12.23 | 1,382.61 | 122.80 |
| 30 | 136.29 | 12.80 | 4,095.74 | 378.23 |
| 100 | unavailable | 12.60 | unavailable | 1,254.95 |

The 6 GiB, 4 vCPU Lima VM crossed the 900 MiB available-memory guard while switching the 100 workspaces back to Node. The harness stopped and cleaned up. No estimate replaces that missing sample. The 100-workspace Blood measurement had already completed. The 10 and 30 runs started Node first. Each size used fresh homes and empty notes. One separate guest saved and recalled a note, and another exercised missing-binary fallback.

## Reproduce on a Linux Dock host

The VM used Dock's Docker backend with runsc, a prepared dock-local:dev image, no published ports, Node 24.24.0 and the arm64 Blood 0.0.28 release build (cross-linked with Zig 0.14.1). The script needs Python 3, access to Docker and a matching trusted Linux binary. Run from the Memro checkout. Check free space on both the host and VM first. On a VM, monitor the enclosing host separately.

```sh
for n in 10 30; do
  python3 blood/dock/ram.py --dock "$DOCK" --binary "$BLOOD_BIN" --count "$n" --batch "$n"
done
python3 blood/dock/ram.py --dock "$DOCK" --binary "$BLOOD_BIN" --count 100 --batch 100 --blood-first
```

Use absolute paths for both executables. Each batch uses a temporary Dock home with fresh random workspace names. The harness verifies runsc and network isolation, refuses to count fallback as Blood, and stops the batch on exit. A smaller batch measures fewer simultaneous workspaces. Creating `abort-benchmark` at the checkout root requests cleanup at the next sample boundary.
