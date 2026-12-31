# Offline memory receipts

Run from the checkout with Node 22.13+ and an existing local SQLite store.
The tool is opt-in. Start from a trusted snapshot.

```sh
node cli/src/memory-log.js initialize
node cli/src/memory-log.js verify "$TRUSTED_HEAD"
node cli/src/memory-log.js append "$TRUSTED_HEAD"
node cli/src/memory-log.js watch "$TRUSTED_HEAD"
```

Store the returned non-null `head` outside this machine and set
`TRUSTED_HEAD` to that value. Refresh it after each trusted checkpoint.
The optional head pins the prefix through that receipt. Without an independent
copy, a rewrite or truncation of both databases can go unnoticed.

Initialization creates a new `memory-log.sqlite` alongside the note store.
Each receipt binds the previous digest, sequence and exact record bytes
using Node's SHA-256. Export flags and embedding updates are excluded.
Verification fails on unlogged rows. Append verifies the prefix first and
adds receipts in a transaction. Watch runs append immediately and every
minute until stopped or a mismatch occurs. Only checkpointed records are
covered. Changes before a checkpoint can go unnoticed. Each pass reads
the full history. No changes are made to notes or their write path.

An intentional deletion raises the same warning as tampering. After
confirming the deletion, stop the watcher, archive the old log and its
trusted head, then run `initialize` on a trusted snapshot and pin the new head.

The default scheduler runs in Node. For the optional Blood scheduler, build
with `blood --frozen build --release -o /trusted/path/memory-log` in this
directory and set `MEMRO_LOG_WATCH_BINARY` to that trusted absolute path.
A missing executable falls back to Node. Both use the same Node verifier.
