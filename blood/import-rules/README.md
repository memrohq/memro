# Experimental repository rule import

From a Git checkout, run `memro connect --offline --import-rules`.
With an account, `memro connect --import-rules` sends eligible bullets
to that account as private project memories. A hosted import needs an
origin URL. Inspect the source files first. The credential filter catches
common patterns and cannot recognize every secret. Ordinary connect
does not import anything.

Each top-level `- ` or `* ` line in AGENTS.md and CLAUDE.md becomes a
procedural memory. Use one complete rule per line. Fenced examples,
Memro-managed blocks, linked files, files over 64 KiB and bullets over
1,000 characters are skipped. Repeating the flag imports new text.
Confirmed imports are tracked by digest per project and destination in
the local profile. Removing a source line leaves previously saved notes
alone. An interrupted save without a local receipt can be repeated.

Node is the default. To try Blood 0.0.28, build this package using
`blood --frozen build --release -o /absolute/path/memro-import-rules`
and set `MEMRO_IMPORT_RULES_BINARY` to that trusted absolute path.
The binary reads the Markdown on stdin. It receives no account settings.
Node handles missing builds, errors and invalid output. Run
`node --test cli/test/import-rules.test.js` from the repository root with
and without the variable to check both paths.
