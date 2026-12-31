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

## Verify an offline export before import

Use a complete JSON array of offline notes in sequence order, the corresponding
standalone `memory-log.sqlite`, and the **final head saved independently** at
that checkpoint. A head supplied by the sender alongside the files cannot
establish that the export is complete. An older head only authenticates a prefix.

```sh
node cli/src/memory-log.js verify-export ./export.json ./memory-log.sqlite "$TRUSTED_HEAD"
```

The command reads only the supplied files. It prints the count and head on
success. A nonzero exit means stop before import. It never imports notes,
updates receipts, or loads a local profile. Keep the verified files unchanged
until import. This is an explicit check, separate from account connection.

For a snapshot, use all `notes.record` values ordered by `seq`, including
previously transferred notes. Keep each JSON object's original UTF-8 bytes.
Whitespace between records is fine. Reformatting a record changes its receipt.
The verifier reads the full array into memory. A partial batch, empty history,
or WAL-mode log cannot be verified this way. Use a closed, standalone receipt
snapshot to avoid creating journal sidecars. Receipts cover saved records,
excluding embeddings and transfer flags.
