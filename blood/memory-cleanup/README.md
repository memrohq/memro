# Local memory cleanup

From the checkout on Node 22.13+ with a local SQLite store, choose a
single pass or run the watcher as a background process. Nothing starts
automatically.

```sh
node cli/src/memory-cleanup.js compact
node cli/src/memory-cleanup.js watch
node cli/src/memory-cleanup.js list "$PROJECT_ID"
```

Watch checks for commits every minute, rebuilding on change and at least
daily to catch aging notes. Restart it if you replace the store file.
Compact and watch print counts. List prints full note text for the specified
project, so keep its output private.

The worker reads unexported rows in batches of at most 64. In the derived
view, exact duplicates (excluding IDs and creation dates) keep the latest
sequence and link to every source ID. Only explicit opposing rules such
as “Always use pnpm” and “Never use pnpm” in the same project are linked
for review. Notes over 30 days old and at least 512 bytes are compressed
losslessly when that saves space.

The view uses additional disk space in `memory-compact.sqlite` alongside
the original. It contains private note data. Rebuild it after exporting
or deleting notes, or remove it while the worker is stopped. Normal recall
and the original store are unchanged. Failed rebuilds roll back.

The optional Blood classifier processes short prefixes locally. Build in
this directory with `blood --frozen build --release -o /trusted/path/cleanup`
and set `MEMRO_CLEANUP_BINARY` to that trusted absolute path. Node handles
missing binaries, errors and malformed output.
