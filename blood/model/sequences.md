# Generated coordination requests

Run `blood pkg fetch` in blood/model with Blood 0.0.28. Set
`MEMRO_TEST_DATABASE_URL` for a disposable PostgreSQL cluster with pgvector
and permission to create and drop test databases. From the repository root
run `node blood/model/replay/sequences.mjs` with Node 24 and Go installed.
The runner overlays a test in the existing API test package. Requests go
only to the loopback test fixture. No running Memro service is needed.

Blood emits 2,048 repeatable sequences of eight operations. Each starts
with a fresh resource and a claim, then mixes two sessions' claims,
ownership checks, renewals, releases and handoffs, ending with another
observation. The Go test checks the HTTP result and the response fields,
including lease identity on renewal by claim. The generator test runs
with the existing frozen Blood suite. The database replay is opt-in.

Each JSON line contains alternating action and expected result integers.
Actions 0–9 encode the five operations above, even for the first session
and odd for the second. Outcomes 1 and 0 denote success and denial.
404 and 409 require those HTTP statuses. A mismatch reports the seed
(line number), step and input prefix for reproduction. Sequences run
serially before expiry. Race and expiry checks live in the separate
cloud lease model and integration tests.
