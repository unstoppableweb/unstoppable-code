import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureE2eProcessSnapshot } from '../../../../scripts/build-e2e-process-snapshot.mjs';
import { resetScenarios } from '../electron/seeders/registerScenario.mjs';
import {
  MOCK_CONTROL_TOKEN_ENV,
  provesMockServer,
} from '../electron/mock-server/control-token.mjs';
import { SUPERVISOR_GRACE_MS } from './process-tree-supervisor.mjs';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '../../../..');
export const HOLDS_MOCK_PORT = process.platform !== 'win32';
const serverEntry = HOLDS_MOCK_PORT
  ? path.join(currentDir, 'mock-server-port-holder.mjs')
  : path.join(currentDir, '../electron/mock-server/start.mjs');
const supervisorEntry = path.join(currentDir, 'process-tree-supervisor.mjs');

process.env[MOCK_CONTROL_TOKEN_ENV] ||= randomUUID();

const HEALTH_TIMEOUT_MS = 10_000;
let sharedServer = null;

export const PERFORMANCE_MOCK_BASE_URL = (
  process.env.CANOPY_PERFORMANCE_MOCK_BASE_URL ?? 'http://127.0.0.1:4012'
).replace(/\/+$/, '');

if (new URL(PERFORMANCE_MOCK_BASE_URL).hostname !== '127.0.0.1')
  throw new Error(
    `CANOPY_PERFORMANCE_MOCK_BASE_URL must use 127.0.0.1, the only address the mock server listens on. It is ${PERFORMANCE_MOCK_BASE_URL}`,
  );

export function currentMockBaseUrl() {
  return (
    process.env.CANOPY_E2E_MOCK_BASE_URL ?? PERFORMANCE_MOCK_BASE_URL
  ).replace(/\/+$/, '');
}

async function healthProblem(baseUrl = PERFORMANCE_MOCK_BASE_URL, instance) {
  const challenge = randomUUID();
  try {
    const response = await fetch(`${baseUrl}/healthz?challenge=${challenge}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(1_000),
    });
    if (!response.ok)
      return new Error(`Health check answered ${response.status}.`);
    const body = await response.json();
    return provesMockServer(body?.proof, challenge) &&
      (instance === undefined || body?.instance === instance)
      ? null
      : new Error('Another server answered the health check.');
  } catch (error) {
    return error;
  }
}

async function requireMockServer(when) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let problem;
  do {
    problem = await healthProblem();
    if (!problem) return;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error(`The mock server did not answer ${when} this sample.`, {
    cause: problem,
  });
}

export async function runWithMockServer(run) {
  await requireMockServer('before');
  const result = await run();
  await requireMockServer('after');
  return result;
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, SUPERVISOR_GRACE_MS + 1_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
  }
}

export async function resetOwnedMockServer(
  child,
  reset = () => resetScenarios(PERFORMANCE_MOCK_BASE_URL),
) {
  try {
    await reset();
  } catch (error) {
    await stopChild(child);
    throw error;
  }
}

export async function ensureMockServer() {
  ensureE2eProcessSnapshot();
  if (!(await healthProblem())) {
    await resetScenarios(PERFORMANCE_MOCK_BASE_URL);
    return { reused: true, stop: async () => undefined };
  }
  if (sharedServer) {
    await sharedServer.stop();
    process.env[MOCK_CONTROL_TOKEN_ENV] = randomUUID();
  }
  sharedServer = await spawnMockServer(PERFORMANCE_MOCK_BASE_URL, (child) =>
    resetOwnedMockServer(child),
  );
  return sharedServer;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export async function startPrivateMockServer() {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const baseUrl = `http://127.0.0.1:${String(await freePort())}`;
    try {
      const server = await spawnMockServer(baseUrl, async () => undefined, {
        instance: randomUUID(),
      });
      return { ...server, baseUrl };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function spawnMockServer(baseUrl, onHealthy, { instance } = {}) {
  const child = spawn(process.execPath, [supervisorEntry, serverEntry], {
    detached: true,
    cwd: repoRoot,
    env: {
      ...process.env,
      CANOPY_E2E_OWNER_PID: String(process.pid),
      CANOPY_E2E_MOCK_BASE_URL: baseUrl,
      ...(instance === undefined ? {} : { CANOPY_E2E_MOCK_INSTANCE: instance }),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let errorOutput = '';
  let started = false;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    if (started) process.stderr.write(chunk);
    errorOutput = `${errorOutput}${chunk}`.slice(-8_000);
  });

  const deadline = Date.now() + 30_000;
  let problem;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Desktop performance mock server exited (${child.exitCode}): ${errorOutput}`,
      );
    }
    problem = await healthProblem(baseUrl, instance);
    if (!problem) {
      started = true;
      await onHealthy(child);
      return { reused: false, stop: () => stopChild(child) };
    }
    await delay(100);
  }

  await stopChild(child);
  throw new Error(
    `Timed out starting the desktop performance mock server: ${errorOutput}`,
    { cause: problem },
  );
}

export const PERF_MCP_OAUTH_PATH_PREFIX = '/perf-mcp-oauth/';
export const PERF_MCP_OAUTH_TOOL_NAME = 'echo';
const PERF_MCP_OAUTH_PROTOCOL_VERSION = '2025-06-18';
const PERF_MCP_OAUTH_MAX_BODY_BYTES = 1024 * 1024;
const PERF_MCP_OAUTH_TOOL_CALL_HOLD_MS = 20;
const PERF_MCP_OAUTH_RPC_METHODS = Object.freeze([
  'initialize',
  'tools/list',
  'tools/call',
]);

function emptyPerfMcpOAuthCounters(serverCount) {
  const credentialCounts = () => ({ authorized: 0, anonymous: 0, wrong: 0 });
  return {
    requests: 0,
    unauthorized: 0,
    tokenRequests: 0,
    authorizeRequests: 0,
    otherRequests: 0,
    rpc: {
      ...Object.fromEntries(
        PERF_MCP_OAUTH_RPC_METHODS.map((method) => [
          method,
          credentialCounts(),
        ]),
      ),
      notifications: 0,
      other: 0,
    },
    toolCalls: [],
    toolCallsInFlight: 0,
    maxToolCallsInFlight: 0,
    servers: Object.fromEntries(
      Array.from({ length: serverCount }, (_, index) => [
        String(index + 1),
        { requests: 0, toolCalls: 0 },
      ]),
    ),
  };
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    request.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > PERF_MCP_OAUTH_MAX_BODY_BYTES) {
        reject(new Error('MCP request body too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function writeJson(response, status, body, headers = {}) {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

export async function startPerfMcpOAuthUpstream({ serverCount }) {
  if (!Number.isInteger(serverCount) || serverCount < 1)
    throw new Error('startPerfMcpOAuthUpstream requires a serverCount');
  const bearers = new Map();
  let counters = emptyPerfMcpOAuthCounters(serverCount);

  const handle = async (request, response) => {
    counters.requests += 1;
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const match = /^\/perf-mcp-oauth\/(\d+)\/(mcp|token|authorize)$/.exec(
      url.pathname,
    );
    const index = match ? Number(match[1]) : 0;
    const perServer = counters.servers[String(index)];
    if (!match || !perServer) {
      counters.otherRequests += 1;
      writeJson(response, 404, { error: 'not_found' });
      return;
    }
    perServer.requests += 1;
    if (match[2] === 'token') {
      counters.tokenRequests += 1;
      await readRequestBody(request);
      writeJson(response, 400, { error: 'invalid_grant' });
      return;
    }
    if (match[2] === 'authorize') {
      counters.authorizeRequests += 1;
      writeJson(response, 400, { error: 'access_denied' });
      return;
    }
    if (request.method === 'DELETE') {
      response.writeHead(200);
      response.end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST, DELETE' });
      response.end();
      return;
    }
    let message;
    try {
      message = JSON.parse(await readRequestBody(request));
    } catch {
      writeJson(response, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    if (
      typeof message !== 'object' ||
      message === null ||
      Array.isArray(message)
    ) {
      counters.rpc.other += 1;
      writeJson(response, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid request' },
      });
      return;
    }
    if (message.id === undefined || message.id === null) {
      counters.rpc.notifications += 1;
      response.writeHead(202);
      response.end();
      return;
    }
    const method = message.method;
    if (!PERF_MCP_OAUTH_RPC_METHODS.includes(method)) {
      counters.rpc.other += 1;
      writeJson(
        response,
        200,
        method === 'ping'
          ? rpcResult(message.id, {})
          : {
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32601, message: 'Method not found' },
            },
      );
      return;
    }
    const authorization = request.headers.authorization ?? '';
    const credential = !authorization
      ? 'anonymous'
      : authorization === `Bearer ${bearers.get(index)}`
        ? 'authorized'
        : 'wrong';
    counters.rpc[method][credential] += 1;
    if (method === 'initialize') {
      const requested = message.params?.protocolVersion;
      writeJson(
        response,
        200,
        rpcResult(message.id, {
          protocolVersion:
            typeof requested === 'string'
              ? requested
              : PERF_MCP_OAUTH_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: `perf-mcp-oauth-${index}`, version: '1.0.0' },
        }),
      );
      return;
    }
    if (method === 'tools/list') {
      writeJson(
        response,
        200,
        rpcResult(message.id, {
          tools: [
            {
              name: PERF_MCP_OAUTH_TOOL_NAME,
              description: 'Returns its text argument.',
              annotations: { readOnlyHint: true },
              inputSchema: {
                type: 'object',
                properties: { text: { type: 'string' } },
                required: ['text'],
                additionalProperties: false,
              },
            },
          ],
        }),
      );
      return;
    }
    if (credential !== 'authorized') {
      counters.unauthorized += 1;
      writeJson(
        response,
        401,
        { error: 'invalid_token' },
        { 'www-authenticate': 'Bearer error="invalid_token"' },
      );
      return;
    }
    const text = String(message.params?.arguments?.text ?? '');
    const current = counters;
    perServer.toolCalls += 1;
    current.toolCalls.push({ server: index, text, atMs: performance.now() });
    current.toolCallsInFlight += 1;
    current.maxToolCallsInFlight = Math.max(
      current.maxToolCallsInFlight,
      current.toolCallsInFlight,
    );
    try {
      await delay(PERF_MCP_OAUTH_TOOL_CALL_HOLD_MS);
    } finally {
      current.toolCallsInFlight -= 1;
    }
    writeJson(
      response,
      200,
      rpcResult(message.id, {
        content: [{ type: 'text', text: `perf-mcp-oauth-${index}: ${text}` }],
      }),
    );
  };

  const server = createHttpServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.unref();
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${String(
    typeof address === 'object' && address ? address.port : 0,
  )}`;
  const route = (index, name) =>
    `${baseUrl}${PERF_MCP_OAUTH_PATH_PREFIX}${String(index)}/${name}`;
  return {
    baseUrl,
    serverUrl: (index) => route(index, 'mcp'),
    tokenUrl: (index) => route(index, 'token'),
    authorizationUrl: (index) => route(index, 'authorize'),
    setBearer(index, token) {
      bearers.set(index, token);
    },
    counters: () => structuredClone(counters),
    resetCounters() {
      counters = emptyPerfMcpOAuthCounters(serverCount);
    },
    async stop() {
      if (!server.listening) return;
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
