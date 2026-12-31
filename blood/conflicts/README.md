# Experimental local contract warnings

Enable `MEMRO_FAST_CONFLICTS=1` for an offline editing agent using this checkout's updated hooks. The hook checks the active symbol summaries before a file edit. Warnings are advisory and do not change the lease decision. Disable the variable to remove the extra active-work lookup.

The Node implementation works by itself. To exercise the native path, build here with Blood 0.0.28 using `blood --frozen build --release -o memro-conflicts`. Install the executable under the private profile's `bin` directory (use `memro-conflicts.exe` on Windows). A missing, failed or timed-out executable uses the in-process Node matcher. This command accepts only the reduced symbol metadata over stdin. No source files or task text are passed.

Only the current session and active peers in the same repository on different branches are compared. The projection covers up to 200 definitions and uses per card. A resolved caller matching the old name and file gets a high-confidence warning. An unresolved reference is lower confidence except for namespaced contracts. Identical snapshots and known shared contract IDs are suppressed. Coverage depends on published snapshots and can lag uncommitted work. This supplements the existing merge and line-range checks.

On Apple Silicon, 50 runs with 200 changed definitions and 200 callers took 3.06 ms median and 3.31 ms p95 with native process startup. The in-process Node matcher took 0.73 ms median and 1.57 ms p95. Node was faster on this fixture. These numbers exclude fetching the active claims. Set `MEMRO_CONFLICT_TEST_BINARY` to the absolute binary and `MEMRO_CONFLICT_BENCH=1` to repeat the measurement with `node --test cli/test/blood-conflicts.test.js`.
