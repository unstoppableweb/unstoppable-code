# Browser-profile clear fixture

Run `run.mjs` through the E2E guard. `PROFILE_CLEAR_ELECTRON` selects another
Electron executable.

The `localhost-test` certificate and private key are public test fixtures, not
credentials. The fixture trusts only that certificate, for three reserved `.test`
hosts mapped to loopback, and never overrides TLS verification globally.

`windows-ownership-diagnostic.mjs` records why the supervisor could not identify an
owned process on Windows. It never bypasses the supervisor.
