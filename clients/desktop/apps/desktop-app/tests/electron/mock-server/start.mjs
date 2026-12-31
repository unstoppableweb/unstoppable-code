import { createServer } from 'node:http';
import {
  handleControlPlaneRequest,
  recordScenarioActivity,
} from './control-plane.mjs';
import { handleCloudRequest } from './routes/cloud.mjs';
import { handleLlmRequest } from './routes/llm.mjs';
import { attachResponsesWebSocket } from './routes/responsesWs.mjs';
import { handleGithubRequest } from './routes/github.mjs';
import { handleLinearRequest } from './routes/linear.mjs';
import { handleJiraRequest } from './routes/jira.mjs';
import { handleAuthUsageRequest } from './routes/authUsage.mjs';
import { handleSharedPlansRequest } from './routes/shared-plans.mjs';
import { handleSharedArtifactsRequest } from './routes/shared-artifacts.mjs';
import { handleCloudProjectsRequest } from './routes/cloud-projects.mjs';
import { handleHostedSettingsRequest } from './routes/hosted-settings.mjs';
import { handleMemorySyncRequest } from './routes/memory-sync.mjs';
import { guardRequestHandler } from './request-guard.mjs';
import { mockServerProof } from './control-token.mjs';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 4011;

function resolvePort() {
  const raw =
    process.env.CANOPY_E2E_MOCK_BASE_URL ?? process.env.CANOPY_CLOUD_BASE_URL;
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.port) {
        return Number(parsed.port);
      }
    } catch {}
  }
  return DEFAULT_PORT;
}

function jsonResponse(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function browserFixtureResponse(response, fixtureId) {
  const fixture =
    fixtureId === 'two'
      ? { title: 'Performance Browser Two', color: '#7c3aed' }
      : { title: 'Performance Browser One', color: '#0891b2' };
  const favicon = encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="${fixture.color}"/></svg>`,
  );
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${fixture.title}</title>
    <link rel="icon" href="data:image/svg+xml,${favicon}" />
  </head>
  <body data-browser-fixture="${fixtureId}">
    <main><h1>${fixture.title}</h1><input aria-label="Fixture input" /></main>
  </body>
</html>`);
}

function recordBrowserFixtureActivity(url) {
  const scenarioKey = url.searchParams.get('scenarioKey');
  if (scenarioKey) recordScenarioActivity(scenarioKey, 'browserFixtureGet');
}

export function createMockServer() {
  const server = createServer(
    {
      connectionsCheckingInterval: 5_000,
      headersTimeout: 15_000,
      requestTimeout: 15_000,
    },
    guardRequestHandler(handleRequest),
  );
  attachResponsesWebSocket(server);
  return server;
}

async function handleRequest(request, response) {
  const url = new URL(
    request.url ?? '/',
    `http://${HOST}:${request.socket.localPort ?? resolvePort()}`,
  );
  const { pathname } = url;

  if (request.method === 'GET' && pathname === '/healthz') {
    jsonResponse(response, 200, {
      ok: true,
      instance: process.env.CANOPY_E2E_MOCK_INSTANCE ?? null,
      proof: mockServerProof(url.searchParams.get('challenge')),
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/__mock/route-error') {
    throw new Error('Deliberate mock-server route failure');
  }

  const orgLogo = /^\/org-logo\/([a-z0-9-]+)\.svg$/.exec(pathname);
  if (request.method === 'GET' && orgLogo) {
    response.writeHead(200, {
      'content-type': 'image/svg+xml',
      'cache-control': 'no-store',
    });
    response.end(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" data-org="${orgLogo[1]}"><rect width="32" height="32" rx="6" fill="#1f5eff"/></svg>`,
    );
    return;
  }

  if (
    request.method === 'GET' &&
    (pathname === '/browser-fixture/one' || pathname === '/browser-fixture/two')
  ) {
    recordBrowserFixtureActivity(url);
    browserFixtureResponse(response, pathname.endsWith('/two') ? 'two' : 'one');
    return;
  }

  if (await handleLlmRequest(request, response, url)) {
    return;
  }
  if (await handleGithubRequest(request, response, url)) {
    return;
  }
  if (await handleLinearRequest(request, response, url)) {
    return;
  }
  if (await handleJiraRequest(request, response, url)) {
    return;
  }
  if (await handleAuthUsageRequest(request, response, url)) {
    return;
  }
  if (await handleHostedSettingsRequest(request, response, url)) {
    return;
  }
  if (await handleSharedPlansRequest(request, response, url)) {
    return;
  }
  if (await handleSharedArtifactsRequest(request, response, url)) {
    return;
  }
  if (await handleCloudProjectsRequest(request, response, url)) {
    return;
  }
  if (await handleMemorySyncRequest(request, response, url)) {
    return;
  }
  if (await handleCloudRequest(request, response, url)) {
    return;
  }

  if (await handleControlPlaneRequest(request, response, url)) {
    return;
  }

  jsonResponse(response, 404, { error: `Unhandled mock route: ${pathname}` });
}

function main() {
  const [socketPath] = process.argv.slice(2);
  const port = resolvePort();
  const server = createMockServer();
  server.listen(
    socketPath ? { path: socketPath } : { port, host: HOST },
    () => {
      process.stdout.write(
        `[mock-server] listening on ${socketPath ?? `http://${HOST}:${port}`}\n`,
      );
      process.send?.('listening');
    },
  );

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('disconnect', () => process.exit(0));
}

main();
