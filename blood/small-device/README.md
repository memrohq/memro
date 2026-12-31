# Small-device coordinator check

These are simulated device measurements from 2026-12-31. No physical
Raspberry Pi was used. The host was an Apple Silicon Mac running Docker
Desktop with native Linux arm64, one CPU of quota, no swap allowance
beyond the memory limit and external networking disabled for each run.
The fixture ran on the writable container layer. CPU speed, storage,
thermal behavior and power use on a Pi may differ substantially.

## Results

The stripped Linux arm64 release from Memro `6e8636f047`, compiled with
Blood 0.0.28, was **5,085,464 bytes (4.85 MiB)**. This exceeds the 1 MiB
figure in [#659](https://github.com/memrohq/memro/issues/659). Compilation
was killed at 512 MiB. A separate build with a 2 GiB cap and Clang installed
succeeded, with a container high-water mark of 2,114,367,488 bytes including
build tools and cache. This does not establish the minimum build memory.

| Cap | Startup | Idle RSS | Peak RSS | Claim p50 / p95 | Recall p50 / p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 512 MiB | 88.890 ms | 29,396 KiB | 29,396 KiB | 1.452 / 1.793 ms | 0.731 / 0.991 ms |
| 256 MiB | 71.457 ms | 29,416 KiB | 29,416 KiB | 1.511 / 1.904 ms | 0.732 / 1.177 ms |

One launch per cap, 512 MiB first. The startup difference can reflect page
cache and scheduling. The coordinator process was measured via Linux
`VmRSS` after one idle second and `VmHWM` after all requests. Whole-container
peak usage including Node 24.12.0, the fixture and cache was 139,759,616
and 139,141,120 bytes respectively.

## Method and reproduction

Use the [verified release build](../README.md) on Linux arm64. With Node 24
in the checkout, run these commands from the repository root.

```sh
node --test blood/small-device/measure.test.mjs
node blood/small-device/measure.mjs /absolute/path/to/memro-blood
```

For a capped run, stage just the following files under a fresh directory
named by `FIXTURE`. Keep the source paths relative to that directory.

- `blood/small-device/measure.mjs`, `cli/package.json`, `cli/src/light-store.js` and `cli/src/child.js`
- The Linux arm64 release as `memro-blood` and the Linux arm64 Node executable as `package/bin/node`

On a native arm64 Docker engine the following reuses the Debian image
from the measurements. The shell replaces the database entrypoint.
The image contains glibc and the shared libraries used by the two binaries.

```sh
for cap in 512m 256m; do
  docker run --rm --platform linux/arm64 --network none --cpus 1 \
    --memory "$cap" --memory-swap "$cap" --cap-drop ALL \
    --security-opt=no-new-privileges --tmpfs /var/lib/postgresql/data \
    -v "$FIXTURE:/work:ro" -w /work -e HOME=/tmp/home \
    --entrypoint /bin/sh pgvector/pgvector:pg16 -ec '
      uname -m
      cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max
      /work/package/bin/node blood/small-device/measure.mjs /work/memro-blood
      cat /sys/fs/cgroup/memory.peak' || exit 1
done
```

The script seeds a disposable SQLite profile with 10,000 short synthetic
notes in one project. It starts only the supplied binary on an ephemeral
loopback port. Startup spans spawn through the first successful health
response, excluding seeding. Each iteration obtains a new file claim,
releases it by lease ID, and searches for a unique ticket word. The test
requires the exact note at rank one. After five warmups it records 100
sequential samples per operation including loopback HTTP and JSON decoding.
Release is checked separately and excluded from both latency measurements.
This exercises keyword lookup and short-lived claims. Semantic search,
concurrent load and sustained operation remain unmeasured.

The hosted `ubuntu-24.04-arm` job runs the same fixture without Docker
resource caps. It checks correctness and prints timings without imposing
a wall-clock performance threshold. This does not change the default
Node coordinator or install a service.
