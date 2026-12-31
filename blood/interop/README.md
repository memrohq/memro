# Offline storage fault tests

**A 503 can mean the note was saved.** If SQLite wrote a complete
write-ahead log (WAL) commit frame but the sync failed, the coordinator
cannot confirm durability. It reports the failure and refuses further
saves until restart. After recovery, retry with the original client-supplied
`save_id`. If the first save omitted that key, check for the note before retrying
because an unkeyed retry can duplicate it.

Use the [Blood build and verification instructions](../README.md) to set
`MEMRO_BLOOD_TEST_BINARY` to a clean release and
`MEMRO_BLOOD_FAULT_BINARY` to a separate, disposable output path. From
this directory with Blood 0.0.28, Node 24 and the SQLite CLI, run

```sh
blood pkg fetch
blood --frozen check
blood --frozen run -- "$MEMRO_BLOOD_FAULT_BINARY"
blood --frozen test --engine native --show-output -k 'disk faults'
```

The generator copies the coordinator into a temporary directory and adds
a filesystem layer to that copy only. Never install the fault binary.
Each case starts in a fresh temporary profile on a test port. The layer
intercepts a single write or sync and then delegates recovery to the host
filesystem. It never fills a disk or changes a filesystem quota.

| Fault | Required result |
| --- | --- |
| ENOSPC on a write | HTTP 503 with an explicit failure and no successful receipt |
| EIO on a file sync | HTTP 503 with the same reporting guarantees, including the ambiguous WAL case above |
| Write delayed by 150 ms | A delayed success with a usable note or lease ID after restart |

The matrix covers memory saves and claims in both DELETE and WAL modes.
The test checks a separate marker to prove that the filesystem operation
was intercepted. A timeout or unrelated error fails the test. After each
case, SQLite and Node inspect the original records, vectors and import
markers. A clean Blood coordinator must find the acknowledged note by
ID and keep the original lease effective against a competing session.
Only the WAL sync failure permits one additional unconfirmed note, and
recovered search must agree with the row count.

These are controlled I/O failures. They do not simulate physical power
loss, controller caches or sustained disk exhaustion.
