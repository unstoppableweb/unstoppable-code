import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const ordinalOf = (index) => String(index).padStart(4, '0');

const seededOrdinals = (count) =>
  Array.from({ length: count }, (_, index) => ordinalOf(index));

const httpHeaders = (ordinal) => ({
  authorization: `Bearer perf-token-${ordinal}`,
  'x-perf-key': `perf-header-${ordinal}`,
  'x-perf-extra': `perf-extra-${ordinal}`,
});

const commandEnv = (ordinal) => ({
  PERF_KEY: `perf-env-${ordinal}`,
  PERF_OTHER: `perf-other-${ordinal}`,
});

const seededServerIds = (index) => {
  const suffix = String(index).padStart(12, '0');
  return {
    httpServer: `20000000-0000-4000-8000-${suffix}`,
    httpConfig: `30000000-0000-4000-8000-${suffix}`,
    commandServer: `40000000-0000-4000-8000-${suffix}`,
    commandConfig: `50000000-0000-4000-8000-${suffix}`,
  };
};

const COMMAND_SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  'const [dir, ordinal] = process.argv.slice(1);',
  'const ok =',
  '  process.env.PERF_KEY === `perf-env-${ordinal}` &&',
  '  process.env.PERF_OTHER === `perf-other-${ordinal}`;',
  "fs.writeFileSync(path.join(dir, ordinal), ok ? 'ok' : 'env-mismatch');",
].join('\n');

const MAIN_HEALTH_CHECK_CLIENT = 'canopy-health-check';
const BODY_LIMIT_BYTES = 64 * 1024;

function isMainHealthCheck(body) {
  try {
    return (
      JSON.parse(body)?.params?.clientInfo?.name === MAIN_HEALTH_CHECK_CLIENT
    );
  } catch {
    return false;
  }
}

export async function startChatDeviceMcpObserver() {
  const requested = new Set();
  const reached = new Set();
  const markerDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-perf-device-mcp-'),
  );
  const server = createServer((request, response) => {
    const refuse = () => response.socket?.destroy();
    const ordinal = /^\/mcp-(\d{4})$/.exec(request.url ?? '')?.[1];
    if (ordinal === undefined) {
      refuse();
      return;
    }
    const chunks = [];
    let bytes = 0;
    request.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= BODY_LIMIT_BYTES) chunks.push(chunk);
    });
    request.on('error', refuse);
    request.on('end', () => {
      if (!isMainHealthCheck(Buffer.concat(chunks).toString('utf8'))) {
        requested.add(ordinal);
        if (
          Object.entries(httpHeaders(ordinal)).every(
            ([name, value]) => request.headers[name] === value,
          )
        )
          reached.add(ordinal);
      }
      refuse();
    });
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  } catch (error) {
    rmSync(markerDir, { recursive: true, force: true });
    throw error;
  }
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const markers = () => {
    const ok = new Set();
    let mismatched = 0;
    for (const name of readdirSync(markerDir)) {
      if (readFileSync(path.join(markerDir, name), 'utf8') === 'ok')
        ok.add(name);
      else mismatched += 1;
    }
    return { ok, mismatched };
  };
  return {
    upstreamUrl: (ordinal) => `http://127.0.0.1:${String(port)}/mcp-${ordinal}`,
    markerDir,
    requested: () => new Set(requested),
    reached: () => new Set(reached),
    markers,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
      rmSync(markerDir, { recursive: true, force: true });
    },
  };
}

export async function prepareWithChatDeviceMcpObserver(count, prepare) {
  const observer = count ? await startChatDeviceMcpObserver() : null;
  try {
    return await prepare(observer);
  } catch (error) {
    await observer?.close().catch(() => undefined);
    throw error;
  }
}

export function chatDeviceMcpServerRecords({ count, timestamp, observer }) {
  const config = (id, values) => ({
    id,
    name: 'Default',
    description: 'Deterministic benchmark configuration.',
    enabled: true,
    envVars: {},
    extraArgs: [],
    extraHeaders: {},
    createdAt: timestamp,
    updatedAt: timestamp,
    ...values,
  });
  return Array.from({ length: count }, (_, index) => {
    const ids = seededServerIds(index);
    const ordinal = ordinalOf(index);
    const definition = (id, values) => ({
      id,
      name: `perf-device-mcp-${values.type}-${ordinal}`,
      description: 'Performance device MCP server.',
      createdAt: timestamp,
      updatedAt: timestamp,
      ...values,
    });
    const headers = httpHeaders(ordinal);
    return [
      {
        definition: definition(ids.httpServer, {
          type: 'http',
          url: observer.upstreamUrl(ordinal),
          headers: { 'X-Perf-Key': headers['x-perf-key'] },
        }),
        configs: [
          config(ids.httpConfig, {
            extraHeaders: { 'X-Perf-Extra': headers['x-perf-extra'] },
            authToken: `perf-token-${ordinal}`,
          }),
        ],
      },
      {
        definition: definition(ids.commandServer, {
          type: 'command',
          command: process.execPath,
          args: ['-e', COMMAND_SCRIPT, observer.markerDir, ordinal],
        }),
        configs: [
          config(ids.commandConfig, {
            envVars: commandEnv(ordinal),
          }),
        ],
      },
    ];
  }).flat();
}

function chatDeviceMcpLaunchCounts(observer, count) {
  const ordinals = seededOrdinals(count);
  const requested = observer.requested();
  const reached = observer.reached();
  const markers = observer.markers();
  const seen = (set) => ordinals.filter((ordinal) => set.has(ordinal)).length;
  return {
    expected: count,
    commandWithEnv: seen(markers.ok),
    commandSpawnedWithoutEnv: markers.mismatched,
    httpRequested: seen(requested),
    httpWithHeaders: seen(reached),
  };
}

export async function verifyChatDeviceMcpLaunches(
  observer,
  count,
  { label, timeoutMs = 30_000, intervalMs = 250 } = {},
) {
  const complete = (counts) =>
    counts.commandWithEnv === count && counts.httpWithHeaders === count;
  const deadline = Date.now() + timeoutMs;
  let counts = chatDeviceMcpLaunchCounts(observer, count);
  while (!complete(counts) && Date.now() < deadline) {
    await delay(intervalMs);
    counts = chatDeviceMcpLaunchCounts(observer, count);
  }
  if (!complete(counts))
    throw new Error(
      `${label}: the provider spawned ${String(counts.commandWithEnv)} of ${String(count)} command MCP servers with their saved env (${String(counts.commandSpawnedWithoutEnv)} spawned without) and reached ${String(counts.httpWithHeaders)} of ${String(count)} device HTTP MCP servers' upstreams with their saved headers (${String(counts.httpRequested)} requested); a launch that skips servers times less work`,
    );
  return counts;
}
