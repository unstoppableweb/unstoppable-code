# Remote Control E2E harness

Specs for Remote Control over a real device relay, against `apps/web` with its own
Postgres database. They run in the Playwright `portal` project, not the Electron
lane.

Before running one:

- `pnpm run build:e2e`, because the desktop bundle needs the
  `CANOPY_E2E_CLOUD_BASE_URL` seam
- `pnpm run prisma:generate:web`
- a pgvector Postgres at `CANOPY_PORTAL_E2E_PG_ADMIN_URL` (default in
  `harness/config.mjs`); the harness creates its own database

```bash
pnpm run test:electron:built apps/desktop-app/tests/electron/remote-control/hosted-mcp.spec.mjs --reporter=list
```

`relay.mjs` starts the relay, `directWebHarness.mjs` the web server, desktop and
pairing, `hostedController.mjs` test-driven controllers, and `mcpAgent.mjs` a hosted
agent with a real OAuth grant.
