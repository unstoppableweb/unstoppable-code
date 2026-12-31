import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { CanopyAppDriver } from '../electron/canopyApp.mjs';
import {
  closeCanopy,
  getMainWindow,
  launchCanopy,
  listPosixProcessStates,
  w5StartupClaimIsQuiescent,
} from '../electron/launchCanopy.mjs';
import {
  seedLegacyMcpOAuthTokens,
  seedMcpServers,
} from '../electron/seeders/seedMcpServers.mjs';
import { buildApprovalRule } from '../electron/seeders/seedWorkspaceApprovals.mjs';
import {
  PERF_MCP_OAUTH_TOOL_NAME,
  startPerfMcpOAuthUpstream,
} from './mock-server.mjs';

export const MCP_OAUTH_PERF_MARKER = 'Canopy-CPERFMCPOAUTH';
export const MCP_OAUTH_PERF_REQUEST_TAG = 'mcp-oauth';
export const MCP_OAUTH_PERF_TAB_ID = 'performance-mcp-oauth-chat';
export const MCP_OAUTH_PERF_COMPLETION_TEXT =
  'Performance MCP OAuth forwarding complete.';
const MCP_OAUTH_PERF_TIMESTAMP = '2026-07-01T12:00:00.000Z';
const MCP_OAUTH_PERF_EXPIRES_AT = '2099-01-01T00:00:00.000Z';

export function mcpOAuthPerfToolCallCount(serverCount) {
  return serverCount * 2;
}

const MANAGED_MCP_SERVER_NAME_MAX_LENGTH = 48;
const MANAGED_MCP_SERVER_DIGEST_LENGTH = 16;

function normalizeManagedMcpServerLabel(value) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/-{2,}/g, '-');
}

export function managedProxyMcpServerName({ friendlyParts, identityParts }) {
  const prefix = 'appproxy';
  const label =
    friendlyParts
      .map(normalizeManagedMcpServerLabel)
      .filter(Boolean)
      .join('-') || 'server';
  const budget =
    MANAGED_MCP_SERVER_NAME_MAX_LENGTH -
    prefix.length -
    3 -
    MANAGED_MCP_SERVER_DIGEST_LENGTH;
  const digest = createHash('sha256')
    .update(
      JSON.stringify(['managed-mcp-server-name-v1', 'proxy', ...identityParts]),
    )
    .digest('hex')
    .slice(0, MANAGED_MCP_SERVER_DIGEST_LENGTH);
  return `${prefix}-${label.slice(0, budget).replace(/-+$/g, '')}--${digest}`;
}

export function canonicalMcpUpstreamUrl(url) {
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.toString();
}

export async function prepareMcpOAuthPerfFixture({ userDataDir, serverCount }) {
  const upstream = await startPerfMcpOAuthUpstream({ serverCount });
  const servers = Array.from({ length: serverCount }, (_, offset) => {
    const index = offset + 1;
    const suffix = String(index).padStart(12, '0');
    const name = `perf-mcp-oauth-${index}`;
    const serverId = `0a000000-0000-4000-8000-${suffix}`;
    const configId = `1a000000-0000-4000-8000-${suffix}`;
    const url = upstream.serverUrl(index);
    const accessToken = `perf-mcp-oauth-access-${index}-${randomUUID()}`;
    upstream.setBearer(index, accessToken);
    return {
      index,
      name,
      serverId,
      configId,
      url,
      accessToken,
      refreshToken: `perf-mcp-oauth-refresh-${index}-${randomUUID()}`,
      proxyServerName: managedProxyMcpServerName({
        friendlyParts: [name],
        identityParts: [serverId, configId],
      }),
      data: {
        definition: {
          id: serverId,
          name,
          description: `Performance OAuth MCP server ${index}.`,
          type: 'http',
          url,
          oauth: {
            clientId: 'perf-mcp-oauth-client',
            authorizationUrl: upstream.authorizationUrl(index),
            tokenUrl: upstream.tokenUrl(index),
            usePkce: true,
          },
          createdAt: MCP_OAUTH_PERF_TIMESTAMP,
          updatedAt: MCP_OAUTH_PERF_TIMESTAMP,
        },
        configs: [
          {
            id: configId,
            name: 'Default',
            description: 'Enabled deterministic benchmark configuration.',
            enabled: true,
            envVars: {},
            extraArgs: [],
            extraHeaders: {},
            createdAt: MCP_OAUTH_PERF_TIMESTAMP,
            updatedAt: MCP_OAUTH_PERF_TIMESTAMP,
          },
        ],
      },
    };
  });
  return {
    userDataDir,
    serverCount,
    toolCallCount: mcpOAuthPerfToolCallCount(serverCount),
    servers,
    upstream,
    prime: null,
  };
}

export function mcpOAuthPerfPluginSelections(fixture) {
  return {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: fixture.servers.map(({ serverId, configId }) => ({
      serverId,
      configId,
    })),
  };
}

export function mcpOAuthPerfApprovalRules(fixture) {
  return fixture.servers.map((server) =>
    buildApprovalRule({
      id: `seeded-rule-allow-mcp-${server.name}`,
      behavior: 'allow',
      target: {
        kind: 'mcp',
        server: server.proxyServerName,
        tool: PERF_MCP_OAUTH_TOOL_NAME,
      },
    }),
  );
}

export function mcpOAuthPerfConversation(fixture) {
  const toolCalls = Array.from({ length: fixture.toolCallCount }, (_, call) => {
    const server = fixture.servers[call % fixture.servers.length];
    return {
      name: `mcp__${server.proxyServerName}__${PERF_MCP_OAUTH_TOOL_NAME}`,
      input: { text: `perf-mcp-oauth-call-${call + 1}` },
    };
  });
  return {
    steps: [
      { toolCalls, stopReason: 'tool_use' },
      { text: MCP_OAUTH_PERF_COMPLETION_TEXT, stopReason: 'end_turn' },
    ],
    captureRequestBodies: true,
  };
}

export function mcpOAuthPerfUserMessage() {
  return `[${MCP_OAUTH_PERF_MARKER}] [Canopy-Mock-Request:${MCP_OAUTH_PERF_REQUEST_TAG}] Call each performance MCP server's echo tool.`;
}

export function mcpOAuthPerfTokenRecords(fixture, encrypted) {
  return fixture.servers.map((server, offset) => ({
    serverId: server.serverId,
    configId: server.configId,
    encryptedAccessTokenBase64: encrypted[offset].access,
    encryptedRefreshTokenBase64: encrypted[offset].refresh,
    upstreamUrl: canonicalMcpUpstreamUrl(server.url),
    clientId: server.data.definition.oauth.clientId,
    authorizationUrl: server.data.definition.oauth.authorizationUrl,
    tokenUrl: server.data.definition.oauth.tokenUrl,
    tokenEndpointAuthMethod: 'none',
    resource: canonicalMcpUpstreamUrl(server.url),
    tokenType: 'Bearer',
    expiresAt: MCP_OAUTH_PERF_EXPIRES_AT,
    updatedAt: MCP_OAUTH_PERF_TIMESTAMP,
  }));
}

export function resolveLaunchSecureDataDir({ secureOverride, dataDir }) {
  const secure = secureOverride?.trim();
  if (secure) return path.resolve(secure);
  return path.join(path.resolve(dataDir.trim()), 'secure-storage');
}

const PRIME_LAUNCH_DISABLED_ENV = Object.freeze([
  'CANOPY_PERFORMANCE_REALISTIC_STARTUP',
  'CANOPY_PERFORMANCE_LIVE_STARTUP_BACKGROUND',
  'CANOPY_PERFORMANCE_CODE_GRAPH_SCHEDULER',
]);

export function mcpOAuthPerfPrimeLaunchEnv(env) {
  if (!env) return env;
  const primeEnv = { ...env };
  for (const name of PRIME_LAUNCH_DISABLED_ENV)
    if (Object.hasOwn(primeEnv, name)) primeEnv[name] = '';
  return primeEnv;
}

const PRIME_SERVICE_TIMEOUT_MS = 60_000;
export const MCP_OAUTH_PERF_SERVICE_TIMEOUT_MS = 30_000;
const SERVICE_READ_TIMEOUT_MS = 10_000;

export async function primeMcpOAuthPerfLaunch(fixture, launchOptions) {
  const startedAt = performance.now();
  const plaintexts = fixture.servers.flatMap((server) => [
    server.accessToken,
    server.refreshToken,
  ]);
  const { electronApp } = await launchCanopy({
    ...launchOptions,
    env: mcpOAuthPerfPrimeLaunchEnv(launchOptions.env),
  });
  let sealed;
  let service;
  let daemon = null;
  let daemonIdentityError;
  try {
    const page = await getMainWindow(electronApp);
    await new CanopyAppDriver(page).waitForShell({ timeout: 60_000 });
    service = await waitForMcpOAuthPerfBackgroundService(
      () => readMcpOAuthPerfBackgroundService(page, fixture),
      { timeoutMs: PRIME_SERVICE_TIMEOUT_MS },
    );
    sealed = await electronApp.evaluate(({ safeStorage }, values) => {
      if (!safeStorage.isEncryptionAvailable())
        throw new Error('Electron safeStorage encryption is unavailable');
      return {
        ciphertexts: values.map((value) =>
          safeStorage.encryptString(value).toString('base64'),
        ),
        secureOverride: process.env.CANOPY_SECURE_DATA_DIR ?? '',
        dataDir: process.env.CANOPY_DATA_DIR ?? '',
      };
    }, plaintexts);
  } finally {
    try {
      daemon = await identifyMcpOAuthPerfProcess(
        readMcpOAuthPerfDaemonPid(launchOptions.userDataDir),
      );
    } catch (error) {
      daemonIdentityError = error instanceof Error ? error.message : `${error}`;
    }
    await closeCanopy(electronApp, launchOptions.userDataDir, {
      keepUserData: true,
    });
  }
  const teardown = await settleMcpOAuthPerfPrimeDaemon({
    userDataDir: launchOptions.userDataDir,
    daemon,
  });
  if (daemonIdentityError) teardown.daemonIdentityError = daemonIdentityError;
  fixture.prime = {
    encrypted: fixture.servers.map((_, offset) => ({
      access: sealed.ciphertexts[offset * 2],
      refresh: sealed.ciphertexts[offset * 2 + 1],
    })),
    secureDataDir: resolveLaunchSecureDataDir({
      secureOverride: sealed.secureOverride,
      dataDir: sealed.dataDir || fixture.userDataDir,
    }),
    service: summarizeMcpOAuthPerfServiceWait(service),
    teardown,
    durationMs: performance.now() - startedAt,
  };
  if (teardown.daemon === 'running')
    throw new Error(
      `MCP OAuth environment: the prime launch's background service (pid ${String(daemon?.pid)}) outlived its app, a stop request and a kill, so the measured launch would share it; prime ${JSON.stringify(mcpOAuthPerfPrimeFacts(fixture))}`,
    );
  return fixture.prime;
}

export function mcpOAuthPerfPrimeFacts(fixture) {
  const prime = fixture?.prime;
  if (!prime) return 'no prime launch';
  return { service: prime.service, teardown: prime.teardown };
}

export function mcpOAuthPerfPrimeSettle(fixture) {
  const prime = fixture?.prime;
  if (!prime) return null;
  return {
    serviceVerdict: prime.service?.verdict ?? null,
    serviceWaitMs: prime.service?.waitedMs ?? null,
    daemon: prime.teardown?.daemon ?? null,
    startupClaimQuiescent: prime.teardown?.startupClaimQuiescent ?? null,
    settleMs: prime.teardown?.settleMs ?? null,
  };
}

export function readMcpOAuthPerfDaemonPid(dataRoot, readFile = readFileSync) {
  try {
    const { pid } = JSON.parse(
      readFile(path.join(dataRoot, 'runtime', 'core.json'), 'utf8'),
    );
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export async function identifyMcpOAuthPerfProcess(
  pid,
  { platform = process.platform, listProcesses = listPosixProcessStates } = {},
) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (platform === 'win32')
    return pidIsAlive(pid) ? { pid, startTime: null } : null;
  const row = (await listProcesses()).find((entry) => entry.pid === pid);
  return row && !String(row.state ?? '').startsWith('Z')
    ? { pid, startTime: row.startTime }
    : null;
}

export async function mcpOAuthPerfProcessIsRunning(identity, options = {}) {
  const current = await identifyMcpOAuthPerfProcess(identity?.pid, options);
  return (
    current !== null &&
    (identity.startTime === null || current.startTime === identity.startTime)
  );
}

function readDaemonShutdownReceipt(dataRoot, pid) {
  try {
    const receipt = JSON.parse(
      readFileSync(
        path.join(dataRoot, `e2e-daemon-shutdown-${String(pid)}.json`),
        'utf8',
      ),
    );
    return typeof receipt?.reason === 'string'
      ? { reason: receipt.reason }
      : { reason: null };
  } catch {
    return null;
  }
}

function runtimeEntries(dataRoot) {
  try {
    return readdirSync(path.join(dataRoot, 'runtime')).sort();
  } catch (error) {
    return error?.code === 'ENOENT' ? [] : `unreadable: ${String(error?.code)}`;
  }
}

export async function settleMcpOAuthPerfPrimeDaemon({
  userDataDir,
  daemon,
  isRunning = mcpOAuthPerfProcessIsRunning,
  signal = (pid, name) => process.kill(pid, name),
  claimQuiescent = w5StartupClaimIsQuiescent,
  readReceipt = readDaemonShutdownReceipt,
  listRuntime = runtimeEntries,
  readPid = readMcpOAuthPerfDaemonPid,
  now = () => Date.now(),
  wait = (ms) => delay(ms),
  exitWaitMs = 10_000,
  stopWaitMs = 30_000,
  killWaitMs = 5_000,
  claimWaitMs = 10_000,
  pollIntervalMs = 100,
}) {
  const startedAt = now();
  const until = async (done, timeoutMs) => {
    const deadline = now() + timeoutMs;
    for (;;) {
      if (await done()) return true;
      if (now() >= deadline) return false;
      await wait(Math.max(0, Math.min(pollIntervalMs, deadline - now())));
    }
  };
  const gone = async () => !(await isRunning(daemon));
  const send = async (name) => {
    if (await gone()) return;
    try {
      signal(daemon.pid, name);
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error;
    }
  };
  const facts = { daemonPid: daemon?.pid ?? null, daemon: 'none' };
  if (daemon) {
    try {
      if (await until(gone, exitWaitMs)) facts.daemon = 'exited';
      else if (typeof daemon.startTime !== 'string' || !daemon.startTime) {
        facts.daemon = 'unverified';
        facts.daemonError =
          'alive after the close; no start time, so not signalled';
      } else {
        await send('SIGTERM');
        if (await until(gone, stopWaitMs)) facts.daemon = 'stopped';
        else {
          await send('SIGKILL');
          facts.daemon = (await until(gone, killWaitMs)) ? 'killed' : 'running';
        }
      }
    } catch (error) {
      facts.daemon = 'unverified';
      facts.daemonError = error instanceof Error ? error.message : `${error}`;
    }
    facts.shutdownReceipt = readReceipt(userDataDir, daemon.pid);
  }
  facts.startupClaimQuiescent = await until(() => {
    try {
      return claimQuiescent(userDataDir);
    } catch {
      return false;
    }
  }, claimWaitMs);
  facts.runtimeEntries = listRuntime(userDataDir);
  facts.descriptorPidAfterClose = readPid(userDataDir);
  facts.settleMs = now() - startedAt;
  return facts;
}

export async function readMcpOAuthPerfBackgroundService(page, fixture) {
  const reading = await page.evaluate(async () => {
    const read = async (fn) => {
      try {
        return { value: await fn() };
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : String(error),
        };
      }
    };
    const [status, proxy] = await Promise.all([
      read(() => window.api.backgroundService.getStatus()),
      read(() => window.mcpServers.getProxyState()),
    ]);
    return { status, proxy };
  });
  return summarizeMcpOAuthPerfServiceReading(fixture, reading);
}

const SERVICE_STATUS_FIELDS = Object.freeze([
  'state',
  'reason',
  'firstReason',
  'retry',
  'recovery',
  'handoff',
  'launch',
  'securityPolicyLikely',
  'securityTools',
  'sequence',
]);

export function summarizeMcpOAuthPerfServiceReading(fixture, reading) {
  const status = reading?.status;
  const proxy = reading?.proxy;
  return {
    status:
      status && 'value' in status && status.value
        ? Object.fromEntries(
            SERVICE_STATUS_FIELDS.filter(
              (field) => status.value[field] !== undefined,
            ).map((field) => [field, status.value[field]]),
          )
        : { unavailable: redactMcpOAuthPerfText(fixture, status?.error) },
    proxy:
      proxy && 'value' in proxy
        ? {
            reached: true,
            ...(Number.isInteger(proxy.value?.port)
              ? { port: proxy.value.port }
              : {}),
            ...(proxy.value?.status === undefined
              ? {}
              : { status: proxy.value.status }),
          }
        : {
            reached: false,
            unavailable: redactMcpOAuthPerfText(fixture, proxy?.error),
          },
  };
}

export function mcpOAuthPerfServiceVerdict(reading) {
  if (reading?.proxy?.reached === true) return 'ready';
  if (reading?.status?.state === 'unavailable') return 'unavailable';
  return 'pending';
}

export function mcpOAuthPerfReadingShowsOutage(reading) {
  return reading?.proxy?.reached === false && reading?.status?.state !== 'ok';
}

export async function waitForMcpOAuthPerfBackgroundService(
  read,
  {
    timeoutMs,
    intervalMs = 250,
    readTimeoutMs = SERVICE_READ_TIMEOUT_MS,
    now = () => Date.now(),
    wait = (ms) => delay(ms),
  },
) {
  const startedAt = now();
  let attempts = 0;
  let reading;
  for (;;) {
    attempts += 1;
    let timer;
    try {
      reading = await Promise.race([
        read(),
        new Promise((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`read timed out after ${readTimeoutMs} ms`)),
            readTimeoutMs,
          );
        }),
      ]);
    } catch (error) {
      reading = {
        error: redactMcpOAuthPerfText(
          null,
          error instanceof Error ? error.message : String(error),
        ),
      };
    } finally {
      clearTimeout(timer);
    }
    const verdict = mcpOAuthPerfServiceVerdict(reading);
    const waitedMs = now() - startedAt;
    if (verdict !== 'pending' || waitedMs >= timeoutMs)
      return {
        ready: verdict === 'ready',
        verdict: verdict === 'pending' ? 'timed_out' : verdict,
        waitedMs,
        attempts,
        reading,
      };
    await wait(Math.max(0, Math.min(intervalMs, timeoutMs - waitedMs)));
  }
}

export function summarizeMcpOAuthPerfServiceWait(wait) {
  if (!wait) return 'not waited';
  return {
    verdict: wait.verdict,
    waitedMs: wait.waitedMs,
    attempts: wait.attempts,
    ...(wait.ready ? {} : { reading: wait.reading }),
  };
}

const SERVICE_LOG_LINE_LIMIT = 8;

export function readMcpOAuthPerfServiceLogTail(
  fixture,
  logsDir,
  readFile = readFileSync,
) {
  if (typeof logsDir !== 'string' || !logsDir) return 'no logs directory';
  let text;
  try {
    text = readFile(path.join(logsDir, 'background-service.log'), 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT'
      ? 'absent'
      : `unreadable: ${String(error?.code)}`;
  }
  const lines = text.split('\n').filter((line) => line.trim());
  return {
    lines: lines.length,
    tail: lines
      .slice(-SERVICE_LOG_LINE_LIMIT)
      .map((line) => redactMcpOAuthPerfText(fixture, line, 600)),
  };
}

export async function describeMcpOAuthPerfRuntime(
  dataRoot,
  { isRunning = mcpOAuthPerfProcessIsRunning, fixture } = {},
) {
  const pid = readMcpOAuthPerfDaemonPid(dataRoot);
  let daemonRunning = null;
  if (pid !== null) {
    try {
      daemonRunning = await isRunning({ pid, startTime: null });
    } catch (error) {
      daemonRunning = `unknown: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  let startupClaimQuiescent;
  try {
    startupClaimQuiescent = w5StartupClaimIsQuiescent(dataRoot);
  } catch (error) {
    startupClaimQuiescent = `unknown: ${String(error?.code)}`;
  }
  const runStartPid = fixture?.measured?.daemonPidAtRunStart;
  const primePid = fixture?.prime?.teardown?.daemonPid;
  return {
    daemonPid: pid,
    daemonRunning,
    startupClaimQuiescent,
    runtimeEntries: runtimeEntries(dataRoot),
    ...(fixture
      ? {
          daemonPidAtRunStart: runStartPid ?? null,
          primeDaemonPid: primePid ?? null,
          runStartIsPrimeDaemon:
            Number.isInteger(runStartPid) && runStartPid === primePid,
        }
      : {}),
  };
}

export function seedMcpOAuthPerfFiles(fixture) {
  if (!fixture.prime?.encrypted)
    throw new Error('seedMcpOAuthPerfFiles needs the prime launch first');
  const seededAtEpochMs = Date.now();
  seedMcpServers({
    userDataDir: fixture.userDataDir,
    servers: fixture.servers.map((server) => server.data),
    preserveIndexEntries: true,
  });
  const { filePath } = seedLegacyMcpOAuthTokens({
    secureDataDir: fixture.prime.secureDataDir,
    records: mcpOAuthPerfTokenRecords(fixture, fixture.prime.encrypted),
  });
  fixture.upstream.resetCounters();
  Object.assign(fixture.prime, { tokenFilePath: filePath, seededAtEpochMs });
  return fixture.prime;
}

export function assessMcpOAuthPerfForwarding(fixture, counters) {
  const failures = [];
  if (counters.toolCalls.length !== fixture.toolCallCount)
    failures.push(
      `${counters.toolCalls.length} of ${fixture.toolCallCount} tool calls reached the upstream with the seeded token`,
    );
  if (counters.unauthorized > 0)
    failures.push(`the upstream answered ${counters.unauthorized} with 401`);
  if (counters.tokenRequests > 0)
    failures.push(
      `${counters.tokenRequests} token request(s) reached the upstream`,
    );
  if (counters.authorizeRequests > 0)
    failures.push(
      `${counters.authorizeRequests} authorization request(s) reached the upstream`,
    );
  return failures;
}

export function summarizeMcpOAuthPerfUpstream(counters, sinceMs) {
  const arrivals = counters.toolCalls.map((call) => call.atMs - sinceMs);
  return {
    requests: counters.requests,
    unauthorized: counters.unauthorized,
    tokenRequests: counters.tokenRequests,
    authorizeRequests: counters.authorizeRequests,
    otherRequests: counters.otherRequests,
    rpc: counters.rpc,
    servers: counters.servers,
    toolCalls: counters.toolCalls.length,
    toolCallArrivalsMs: arrivals,
    toolCallArrivalSpreadMs:
      arrivals.length > 0 ? Math.max(...arrivals) - Math.min(...arrivals) : 0,
    maxToolCallsInFlight: counters.maxToolCallsInFlight,
  };
}

export function mcpOAuthPerfToolsCachePath(userDataDir) {
  return path.join(userDataDir, 'mcp-servers', 'tools-cache.json');
}

export function readMcpOAuthPerfToolsCache(fixture, notBeforeEpochMs) {
  const cachePath = mcpOAuthPerfToolsCachePath(fixture.userDataDir);
  let entries = {};
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
      if (parsed?.version === 1 && parsed.entries) entries = parsed.entries;
    } catch {}
  }
  return fixture.servers.map((server) => {
    const entry = entries[`${server.serverId}:${server.configId}`];
    const discoveredAt = Date.parse(entry?.discoveredAt ?? '');
    const current =
      Number.isFinite(discoveredAt) &&
      discoveredAt >= notBeforeEpochMs &&
      Array.isArray(entry.tools) &&
      entry.tools.includes(PERF_MCP_OAUTH_TOOL_NAME);
    return {
      server: server.index,
      present: current,
      ...(current
        ? { discoveredAfterSeedMs: discoveredAt - notBeforeEpochMs }
        : {}),
    };
  });
}

const DIAGNOSTIC_TEXT_LIMIT = 300;
const DIAGNOSTIC_LIST_LIMIT = 40;
const MAIN_LOG_LINE_LIMIT = 40;
const MAIN_LOG_PATTERN = /plugin-resolver|mcp|oauth|proxy/i;
export const MCP_OAUTH_PERF_SERVICE_LOG_PATTERN =
  /background[ -]service|core runtime|daemon|startup[ -]claim/i;
const SEEDED_TOKEN_PATTERN = /perf-mcp-oauth-(?:access|refresh)-[0-9a-f-]*/gi;

export function redactMcpOAuthPerfText(
  fixture,
  value,
  limit = DIAGNOSTIC_TEXT_LIMIT,
) {
  let text = typeof value === 'string' ? value : String(value ?? '');
  for (const server of fixture?.servers ?? [])
    for (const secret of [server.accessToken, server.refreshToken])
      if (secret) text = text.split(secret).join('[redacted]');
  text = text
    .replace(SEEDED_TOKEN_PATTERN, '[redacted]')
    .replace(/(bearer\s+)(?!\[redacted\])[^\s"',;}\]]+/gi, '$1[redacted]');
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function capList(values, limit = DIAGNOSTIC_LIST_LIMIT) {
  return values.length <= limit
    ? values
    : [...values.slice(0, limit), `…${values.length - limit} more`];
}

function splitMcpToolName(name) {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match ? { server: match[1], tool: match[2] } : null;
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

export function mcpOAuthPerfRequestToolResults(fixture, body) {
  const results = [];
  for (const message of Array.isArray(body?.messages) ? body.messages : []) {
    for (const block of Array.isArray(message?.content) ? message.content : [])
      if (block?.type === 'tool_result')
        results.push({
          isError: block.is_error === true,
          text: redactMcpOAuthPerfText(fixture, toolResultText(block.content)),
        });
  }
  for (const item of Array.isArray(body?.input) ? body.input : [])
    if (item?.type === 'function_call_output')
      results.push({
        text: redactMcpOAuthPerfText(fixture, toolResultText(item.output)),
      });
  return results;
}

const MCP_TOOL_NAME_PATTERN = /\bmcp__[A-Za-z0-9_.-]+/g;

export function mcpOAuthPerfDeferredToolNames(body) {
  const names = new Set();
  for (const message of Array.isArray(body?.messages) ? body.messages : []) {
    if (message?.role !== 'user') continue;
    const parts =
      typeof message.content === 'string'
        ? [message.content]
        : (Array.isArray(message.content) ? message.content : [])
            .filter((part) => part?.type === 'text')
            .map((part) => part.text);
    for (const text of parts)
      if (typeof text === 'string')
        for (const [match] of text.matchAll(MCP_TOOL_NAME_PATTERN)) {
          const name = match.replace(/\.+$/, '');
          if (splitMcpToolName(name)) names.add(name);
        }
  }
  return [...names];
}

function groupMcpToolNames(names, perfServers) {
  const byServer = new Map();
  const other = [];
  for (const name of names) {
    const split = splitMcpToolName(name);
    if (!split) {
      other.push(name);
      continue;
    }
    const tools = byServer.get(split.server) ?? [];
    tools.push(split.tool);
    byServer.set(split.server, tools);
  }
  return {
    mcpServers: Object.fromEntries(
      [...byServer].map(([server, tools]) => [
        server,
        perfServers.has(server) || /^app(?:proxy|dyn)-/.test(server)
          ? capList(tools, 10)
          : tools.length,
      ]),
    ),
    other,
  };
}

export function summarizeMcpOAuthPerfModelRequests(fixture, requests) {
  const list = Array.isArray(requests) ? requests : [];
  const expected = fixture.servers.map(
    (server) => `mcp__${server.proxyServerName}__${PERF_MCP_OAUTH_TOOL_NAME}`,
  );
  const perfServers = new Set(fixture.servers.map((s) => s.proxyServerName));
  const first = list.find(
    (request) =>
      Array.isArray(request?.toolNames) && request.toolNames.length > 0,
  );
  let offered = null;
  if (first) {
    const names = first.toolNames.filter((name) => typeof name === 'string');
    const deferred =
      first.body === undefined
        ? null
        : mcpOAuthPerfDeferredToolNames(first.body);
    const deferredOnly = (deferred ?? []).filter(
      (name) => !names.includes(name),
    );
    const grouped = groupMcpToolNames([...names, ...deferredOnly], perfServers);
    offered = {
      index: first.index,
      tag: first.tag ?? null,
      toolCount: names.length,
      deferredToolCount:
        deferred === null ? 'body not captured' : deferredOnly.length,
      mcpServers: grouped.mcpServers,
      nonMcpTools: capList(grouped.other),
      scriptedToolsOffered: expected.filter((name) => names.includes(name))
        .length,
      scriptedToolsDeferred: expected.filter((name) =>
        deferredOnly.includes(name),
      ).length,
      scriptedToolsMissing: expected.filter(
        (name) => !names.includes(name) && !deferredOnly.includes(name),
      ),
    };
  }
  const captured = list.findLast((request) => request?.body !== undefined);
  return {
    requests: list.length,
    tags: capList(list.map((request) => request?.tag ?? null)),
    toolResultIds: list.map((request) =>
      Array.isArray(request?.toolResultIds) ? request.toolResultIds.length : 0,
    ),
    firstRequestWithTools: offered,
    toolResults: captured
      ? capList(
          mcpOAuthPerfRequestToolResults(fixture, captured.body),
          fixture.toolCallCount + 2,
        )
      : 'no request body captured',
  };
}

export async function fetchMcpOAuthPerfModelRequests(baseUrl, marker) {
  const url = `${baseUrl}/__mock/requests?key=${encodeURIComponent(marker)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok)
    throw new Error(`${url} responded ${String(response.status)}`);
  const parsed = await response.json();
  return Array.isArray(parsed?.requests) ? parsed.requests : [];
}

export function summarizeMcpOAuthPerfTranscript(fixture, tab, marker) {
  if (!tab) return 'tab not found';
  const messages = Array.isArray(tab.messages) ? tab.messages : [];
  const sentAt = messages.findLastIndex(
    (message) =>
      message?.role === 'user' && JSON.stringify(message).includes(marker),
  );
  const turn = sentAt < 0 ? [] : messages.slice(sentAt + 1);
  const toolUses = [];
  const toolResults = [];
  const errors = [];
  for (const message of turn) {
    for (const block of Array.isArray(message?.blocks) ? message.blocks : []) {
      if (block?.type === 'tool_use') toolUses.push(String(block.toolName));
      else if (block?.type === 'tool_result')
        toolResults.push({
          toolName: String(block.toolName),
          isError: block.isError === true,
          output: redactMcpOAuthPerfText(
            fixture,
            typeof block.output === 'string'
              ? block.output
              : JSON.stringify(block.output ?? ''),
          ),
        });
      else if (
        message.role === 'system' &&
        block?.type === 'text' &&
        typeof block.text === 'string'
      )
        errors.push(redactMcpOAuthPerfText(fixture, block.text));
    }
  }
  const refs = tab.pluginSelections?.mcpServerRefs;
  const selected = Array.isArray(refs) ? refs : [];
  return {
    messages: messages.length,
    selectedMcpServers: Array.isArray(refs)
      ? {
          count: selected.length,
          seededMissing: fixture.servers
            .filter(
              (server) =>
                !selected.some(
                  (ref) =>
                    ref?.serverId === server.serverId &&
                    ref?.configId === server.configId,
                ),
            )
            .map((server) => server.index),
        }
      : 'no mcpServerRefs on the tab',
    userMessageFound: sentAt >= 0,
    toolUses: capList(toolUses),
    toolResults: capList(toolResults, fixture.toolCallCount + 2),
    systemRows: capList(errors, 5),
  };
}

export function summarizeMcpOAuthPerfServerStatus(fixture, statuses) {
  const list = Array.isArray(statuses) ? statuses : [];
  return fixture.servers.map((server) => {
    const entry = list.find(
      (candidate) => candidate?.serverId === server.serverId,
    );
    if (!entry) return { server: server.index, status: 'missing' };
    const config = (Array.isArray(entry.configs) ? entry.configs : []).find(
      (candidate) => candidate?.configId === server.configId,
    );
    return {
      server: server.index,
      connectionStatus: entry.connectionStatus,
      reachability: entry.reachability,
      handler: entry.handler,
      handlerSource: entry.handlerSource,
      auth: config
        ? {
            authStatus: config.authStatus,
            canRefresh: config.canRefresh,
            expiresAt: config.expiresAt,
            ...(config.lastError
              ? { lastError: redactMcpOAuthPerfText(fixture, config.lastError) }
              : {}),
          }
        : 'config missing',
    };
  });
}

export async function readMcpOAuthPerfProxyHealth(port) {
  if (!Number.isInteger(port) || port <= 0) return 'no proxy port';
  const response = await fetch(`http://127.0.0.1:${String(port)}/health`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) return `health responded ${String(response.status)}`;
  const health = await response.json();
  return { status: health?.status, routeCount: health?.routeCount };
}

export function watchMcpOAuthPerfMainLog(
  electronApp,
  fixture,
  {
    pattern = MAIN_LOG_PATTERN,
    limit = MAIN_LOG_LINE_LIMIT,
    keep = 'first',
  } = {},
) {
  const lines = [];
  let dropped = 0;
  let child = null;
  try {
    child = electronApp?.process?.() ?? null;
  } catch {
    child = null;
  }
  const accept = (label, line) => {
    if (!line.trim() || !pattern.test(line)) return;
    if (lines.length >= limit) {
      dropped += 1;
      if (keep !== 'last') return;
      lines.shift();
    }
    lines.push(`${label}: ${redactMcpOAuthPerfText(fixture, line)}`);
  };
  const listeners = [];
  for (const [label, stream] of [
    ['out', child?.stdout],
    ['err', child?.stderr],
  ]) {
    if (!stream || typeof stream.on !== 'function') continue;
    const decoder = new TextDecoder();
    let partial = '';
    const onData = (chunk) => {
      partial +=
        typeof chunk === 'string'
          ? chunk
          : decoder.decode(chunk, { stream: true });
      const complete = partial.split('\n');
      partial = complete.pop() ?? '';
      for (const line of complete) accept(label, line.replace(/\r$/, ''));
      if (partial.length > 4096) {
        accept(label, partial);
        partial = '';
      }
    };
    stream.on('data', onData);
    listeners.push([stream, onData]);
  }
  const observable = listeners.length > 0;
  return {
    snapshot: () =>
      !observable
        ? 'main output not observable'
        : { lines: [...lines], ...(dropped > 0 ? { dropped } : {}) },
    stop() {
      for (const [stream, onData] of listeners) stream.off('data', onData);
      listeners.length = 0;
    },
  };
}

export async function cleanupMcpOAuthPerfFixture(fixture) {
  await fixture?.mcpOAuth?.upstream.stop();
}
