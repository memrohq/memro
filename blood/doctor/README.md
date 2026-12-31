# Standalone offline doctor

For the same offline checks with only Node installed, run `node blood/doctor/diagnose.mjs`. It uses built-ins only. A standalone Blood profile does not need Node.

The normal `memro doctor` stays on Node. Build this optional diagnostic from this directory with Blood 0.0.28 using `blood pkg fetch && blood --frozen build --release -o memro-doctor`. Run the single executable without arguments. Use the regular Node doctor for hosted setup and tool configuration.

The two lines report independent checks. A three-second Node probe tests an in-memory node:sqlite query and reports whether the version meets the 22.13 baseline. Even when Node cannot run, the native diagnostic checks offline profile files, validates the port and asks the loopback listener for a fresh health proof. It never sends credentials, follows redirects, starts a service or opens the user's notes. An unreachable port and an occupied port with a wrong proof need different investigation. An old coordinator may also fail the proof check. This diagnostic does not kill processes or suggest deleting data.

Run `DOCTOR_BINARY=/absolute/path/to/memro-doctor node --test check.mjs` with Node 24. Tests use a disposable home and ephemeral listener.
