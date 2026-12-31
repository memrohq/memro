# Experimental WebAssembly keyword search

This is a local prototype for the website and VS Code. It does not publish a page, install an extension or start a coordinator.

From the repository root with Blood 0.0.28, wasm-ld and Node 24 available, run the following commands. If wasm-ld is outside PATH, set BLOOD_WASM_LD to its absolute path.

```sh
(cd blood/wasm && blood --frozen test && blood --frozen build --release --target wasm32-wasi -o search.wasm)
node blood/wasm/stage.mjs
(cd integrations/vscode && npm ci --ignore-scripts && npm run compile && node --test test/local-search.test.cjs)
```

Open the generated `blood/wasm/demo.html` directly. Six synthetic memories and the compiled module are embedded. The page makes no external requests and its content security policy disallows connections. Both hosts use the same bounded in-memory stdin/stdout adapter. A missing or failed WebAssembly build falls back to JavaScript locally.

In a trusted, local VS Code extension development window, run **Memro: Search Local SQLite Notes (Experimental)**. Enter the exact project ID and a query. The command opens the existing SQLite store read-only on a worker thread and includes the chosen project and global notes. It needs a VS Code runtime providing node:sqlite. Neither the existing Recall command nor the default backend changes. The new command never redirects a local query to a hosted service.

The ranker returns up to ten results by distinct matching words, newest first on ties for SQLite. It has no model or stemmer. This is narrower than the coordinator’s BM25 and semantic search. Inputs over 8 MiB use the JavaScript fallback. Generated files are ignored by Git. Re-run the staging command after each module build.
