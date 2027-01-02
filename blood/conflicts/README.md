# Experimental local contract warnings

Run `npm ci --prefix blood/conflicts --ignore-scripts` from the checkout to install the pinned JS/TS parser. Enable `MEMRO_FAST_CONFLICTS=1` for an offline editing agent using this checkout's updated hooks. The hook checks the active symbol summaries before a file edit. Warnings are advisory and do not change the lease decision. Disable the variable to remove the extra active-work lookup.

The Node implementation works by itself. To exercise the native path, build here with Blood 0.0.28 using `blood --frozen build --release -o memro-conflicts`. Install the executable under the private profile's `bin` directory (use `memro-conflicts.exe` on Windows). A missing, failed or timed-out executable uses the in-process Node matcher. This command accepts only the reduced symbol metadata over stdin. No source files or task text are passed.

Only the current session and active peers in the same repository on different branches are compared. The projection covers up to 200 definitions and uses per card. A resolved caller matching the old name and file gets a high-confidence warning. Unresolved names stay quiet. Both agents must publish typed projections. Babel classifies JS/TS calls, imports and type references in the detached scanner. If the parser is absent, those calls stay quiet. Go and Python use the existing declaration and binding parsers. Shared schema checks match namespaced contracts. The scanner does not infer dynamic types or track individual properties through type aliases. Identical snapshots and known shared contract IDs are suppressed. Coverage depends on published snapshots and can lag uncommitted work. This supplements the existing merge and line-range checks.

On Apple Silicon, 50 runs with 200 changed definitions and 200 callers took 3.29 ms median and 3.59 ms p95 with native process startup. The in-process Node matcher took 0.72 ms median and 2.17 ms p95. Node was faster on this fixture. These numbers exclude fetching the active claims. Set `MEMRO_CONFLICT_TEST_BINARY` to the absolute binary and `MEMRO_CONFLICT_BENCH=1` to repeat the measurement with `node --test cli/test/blood-conflicts.test.js`.

With the same binary variable set, run `MEMRO_FAST_CONFLICTS=1 node bench/coordination/semantic.mjs --local-matchers --check` to compare the Node fallback and the binary directly on the CI fixture. Omit `--local-matchers` to run the original Node scanner and Go server baseline.

### Calls in an open file

With the opt-in enabled, the local edit hook also checks the current file
and files held by the editing session, even when the call line is unchanged.
This check needs a live peer claim on the changed definition and a published
parameter or return-type change. It resolves direct local JS/TS and Python
imports and follows one explicit JS/TS named re-export, including aliases.
It skips wildcard and default forwarding. An ignored return value does not trigger a return-type warning.
It checks at most eight callers and eight imported modules, up to 64 KiB
each, within the same 60 ms deadline. The live check reserves 80 path probes
for direct resolution and allows up to 32 separate probes for forwarded
names across the scan. It skips linked and hidden paths
and leaves dynamic imports and cross-language contracts unresolved.

Only local symbol metadata reaches the matcher. A fourth entry in a use row
can name the caller file. Both matchers ignore same-file edges. Caller text
and caller paths from this check are never added to the shared heartbeat.
The warning is advisory. Normal file claims still run.

### One check for an export and its download

With `MEMRO_FAST_CONFLICTS=1`, the offline Node and standalone Blood edit
hooks can suggest one person to check a download across two files. For
example, when different sessions hold `db/invoice_export.sql` and
`web/invoiceDownload.mjs`, check that the filename and the contents refer
to the same invoice. The lowest session ID in lexical order is the
suggested owner. The hooks do not run the check or assign a task.

The hint uses live local file leases in the same repository namespace.
Set `MEMRO_REPO` for the standalone hook. The matcher looks for complementary
operations and one unambiguous artifact in each filename. It skips multi-file
edits and snapshots over 500 rows. It reads no peer source, intent or notes.
This filename heuristic supplements the symbol warnings and never grants
or blocks an edit.
