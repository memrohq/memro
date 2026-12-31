# Start the offline coordinator at login

After enabling local fast mode with a verified binary, run `node blood/service/login.mjs install` from a stable checkout. To remove it, run `node blood/service/login.mjs uninstall` with the same Node executable and checkout. Remove it before moving either one. Only the current account is supported. Registration takes effect at the next login. Uninstall leaves an active session alone.

The login entry uses launchd, the default systemd user configuration directory or an interactive Windows task. It checks the selected offline engine and binary checksum again on login, uses an ephemeral port and respects the existing writer lock. It does not change the default engine. If startup fails, the normal hook startup and Node fallback remain available. Run `node --test blood/service/login.test.mjs` for temporary-file tests with simulated service commands.
