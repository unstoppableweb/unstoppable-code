import { withMcpToolsCacheLock, writeMcpToolsCache } from './tools-cache-disk';
import { findAccountMcpConnection } from '../canopy-cloud/mcp-connections';
import { getMcpHttpAuthDefault } from '@canopy/execution-engine/lib/mcp-http-auth';
import {
  readMcpAccountIndexEntry,
  readMcpAccountIndexLookup,
} from './account-routing';
import {
  computeMcpAccountConnectionRevision,
  computeMcpToolsSourceFingerprint,
  withoutLegacyMcpToolsCacheEntries,
} from '@canopy/core-runtime/node/catalog';
import { readFile } from 'node:fs/promises';
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { DEFAULT_MCP_HTTP_AUTH_HANDLER } from '@canopy/desktop-shared/types';
import type {
  McpHttpAuthHandler,
  McpServerConfigData,
  McpServerDefinitionData,
  McpServerFile,
  McpServerHealthCheckResult,
  McpServerToolsCacheEntry,
  McpServerToolsCacheFile,
} from '@canopy/execution-engine/types/mcp-servers';
import { normalizeMcpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import {
  NO_MCP_SERVER_VAULT_SLOTS,
  readMcpServerVaultSlots,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import {
  getMcpServerFilePath,
  getMcpServerToolsCacheFilePath,
} from '../lib/paths';
import {
  isMcpServerReadRefusal,
  mcpOAuthProbeUnavailableError,
  readMcpServerIndexFromDaemon,
  type McpServerIndexRead,
} from '../lib/daemon-mcp-server-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  McpOAuthFactsUnavailableError,
  mcpOAuthToolsCacheReachesSignIn,
  readMcpOAuthTokenRevision,
  readMcpOAuthToolsCacheRevision,
} from './oauth-facts-cache';
import { waitForFirstMcpOAuthSeedAttempt } from './oauth-seed-attempt';
import {
  fetchPinnedHttpDeleteResponse,
  fetchPinnedHttpResponse,
  type PinnedHttpAddress,
} from '@canopy/core-runtime/node/mcp-oauth/pinned-http-fetch';
import {
  MCP_ACCEPT_HEADER,
  MCP_MAX_RESPONSE_BYTES as MCP_DISCOVERY_MAX_RESPONSE_BYTES,
  readMcpJsonRpcMessage,
  type McpJsonRpcMessage,
} from '@canopy/mcp-oauth-core';
import { listMcpToolNames, McpToolDiscoveryError } from './tool-list';

export { MCP_ACCEPT_HEADER } from '@canopy/mcp-oauth-core';
import { noteMcpEgressHost } from '../local-only/mcp-egress-hosts';

const MCP_TOOLS_MAX_AGE_MS = 24 * 60 * 60_000;
export const MCP_PROTOCOL_VERSION = '2025-06-18';
const MCP_SUPPORTED_PROTOCOL_VERSIONS = new Set([
  MCP_PROTOCOL_VERSION,
  '2025-03-26',
  '2024-11-05',
]);
const MCP_MAX_REDIRECTS = 5;
const MCP_SESSION_CLOSE_TIMEOUT_MS = 1_000;
const PRIVATE_NETWORKS = new BlockList();
const LOOPBACK_NETWORKS = new BlockList();
LOOPBACK_NETWORKS.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_NETWORKS.addAddress('::1', 'ipv6');
PRIVATE_NETWORKS.addSubnet('0.0.0.0', 8, 'ipv4');
PRIVATE_NETWORKS.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_NETWORKS.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE_NETWORKS.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_NETWORKS.addSubnet('169.254.0.0', 16, 'ipv4');
PRIVATE_NETWORKS.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_NETWORKS.addSubnet('192.0.0.0', 24, 'ipv4');
PRIVATE_NETWORKS.addSubnet('192.0.2.0', 24, 'ipv4');
PRIVATE_NETWORKS.addSubnet('192.88.99.0', 24, 'ipv4');
PRIVATE_NETWORKS.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_NETWORKS.addSubnet('198.18.0.0', 15, 'ipv4');
PRIVATE_NETWORKS.addSubnet('198.51.100.0', 24, 'ipv4');
PRIVATE_NETWORKS.addSubnet('203.0.113.0', 24, 'ipv4');
PRIVATE_NETWORKS.addSubnet('224.0.0.0', 4, 'ipv4');
PRIVATE_NETWORKS.addSubnet('240.0.0.0', 4, 'ipv4');
PRIVATE_NETWORKS.addAddress('::', 'ipv6');
PRIVATE_NETWORKS.addAddress('::1', 'ipv6');
PRIVATE_NETWORKS.addSubnet('64:ff9b:1::', 48, 'ipv6');
PRIVATE_NETWORKS.addSubnet('100::', 64, 'ipv6');
PRIVATE_NETWORKS.addSubnet('2001::', 23, 'ipv6');
PRIVATE_NETWORKS.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_NETWORKS.addSubnet('fe80::', 10, 'ipv6');
PRIVATE_NETWORKS.addSubnet('ff00::', 8, 'ipv6');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cacheKey(serverId: string, configId: string): string {
  return `${serverId}:${configId}`;
}

function normalizeCache(value: unknown): McpServerToolsCacheFile {
  if (!isRecord(value)) return { version: 1, entries: {} };
  if (value.version !== 1 || !isRecord(value.entries)) {
    return { version: 1, entries: {} };
  }
  const entries: McpServerToolsCacheFile['entries'] = {};
  for (const [key, raw] of Object.entries(value.entries)) {
    if (
      isRecord(raw) &&
      Array.isArray(raw.tools) &&
      raw.tools.every((tool) => typeof tool === 'string') &&
      typeof raw.discoveredAt === 'string'
    ) {
      entries[key] = {
        tools: [...raw.tools],
        discoveredAt: raw.discoveredAt,
        ...(typeof raw.sourceFingerprint === 'string'
          ? { sourceFingerprint: raw.sourceFingerprint }
          : {}),
      };
    }
  }
  return { version: 1, entries };
}

export async function readMcpToolsCache(): Promise<McpServerToolsCacheFile> {
  try {
    return normalizeCache(
      JSON.parse(await readFile(getMcpServerToolsCacheFilePath(), 'utf8')),
    );
  } catch {
    return { version: 1, entries: {} };
  }
}

let toolsCacheMutationQueue: Promise<void> = Promise.resolve();

const UNCACHED_SOURCE_PREFIX = 'uncached-index:';

function isUncachedSource(fingerprint: string | undefined): boolean {
  return fingerprint?.startsWith(UNCACHED_SOURCE_PREFIX) === true;
}

export async function writeMcpToolsCacheEntry(
  serverId: string,
  configId: string,
  entry: McpServerToolsCacheEntry,
): Promise<void> {
  if (isUncachedSource(entry.sourceFingerprint)) return;
  const mutation = toolsCacheMutationQueue.then(() =>
    withMcpToolsCacheLock(async () => {
      const read = await readMcpToolsCache();
      const cache: McpServerToolsCacheFile = {
        version: 1,
        entries: withoutLegacyMcpToolsCacheEntries(read.entries),
      };
      cache.entries[cacheKey(serverId, configId)] = {
        tools: [...entry.tools],
        discoveredAt: entry.discoveredAt,
        ...(entry.sourceFingerprint
          ? { sourceFingerprint: entry.sourceFingerprint }
          : {}),
      };
      await writeMcpToolsCache(cache);
    }),
  );
  toolsCacheMutationQueue = mutation.catch(() => undefined);
  await mutation;
}

export async function getMcpToolsCacheEntry(
  serverId: string,
  configId: string,
  expectedSourceFingerprint?: string,
): Promise<McpServerToolsCacheEntry | null> {
  if (isUncachedSource(expectedSourceFingerprint)) return null;
  const cache = await readMcpToolsCache();
  const entry = cache.entries[cacheKey(serverId, configId)];
  if (
    !entry ||
    (expectedSourceFingerprint !== undefined &&
      entry.sourceFingerprint !== expectedSourceFingerprint)
  ) {
    return null;
  }
  return {
    tools: [...entry.tools],
    discoveredAt: entry.discoveredAt,
    ...(entry.sourceFingerprint
      ? { sourceFingerprint: entry.sourceFingerprint }
      : {}),
  };
}

type McpToolsOAuthRevision = string | (() => Promise<string>);

export async function mcpToolsSourceFingerprint(
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
  oauthRevision: McpToolsOAuthRevision = 'missing',
  vaultSlots: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): Promise<string> {
  return (await mcpToolsSource(definition, config, oauthRevision, vaultSlots))
    .fingerprint;
}

export async function mcpToolsSource(
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
  oauthRevision: McpToolsOAuthRevision = 'missing',
  vaultSlots: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): Promise<{
  readonly fingerprint: string;
  readonly accountConnectionId?: string;
  readonly accountConnectionRevision?: string;
}> {
  const indexLookup = await readMcpAccountIndexLookup(definition.id);
  const indexEntry =
    indexLookup.kind === 'row' ? indexLookup.fields : undefined;
  const preferences = await readPreferencesFile();
  const handler = getMcpHttpAuthDefault(
    definition,
    indexEntry,
    preferences.mcpHttpAuthDefaultHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER,
  );
  const connection =
    handler === 'account'
      ? await findAccountMcpConnection({
          curatedKey: definition.curated?.key,
          accountConnectionId: indexEntry?.accountConnectionId,
          configId: config.id,
        }).catch((): undefined => undefined)
      : undefined;
  const revision = !mcpOAuthToolsCacheReachesSignIn(
    definition,
    config,
    handler,
    vaultSlots,
  )
    ? 'missing'
    : typeof oauthRevision === 'string'
      ? oauthRevision
      : await oauthRevision();

  const fingerprint = computeMcpToolsSourceFingerprint({
    definition,
    config,
    oauthRevision: revision,
    handler,
    accountConnectionId: indexEntry?.accountConnectionId,
    connection,
  });
  return {
    fingerprint:
      indexLookup.kind === 'unknown'
        ? `${UNCACHED_SOURCE_PREFIX}${fingerprint}`
        : fingerprint,
    ...(connection
      ? {
          accountConnectionId: connection.id,
          accountConnectionRevision:
            computeMcpAccountConnectionRevision(connection),
        }
      : {}),
  };
}

export function mergeConfigIntoDefinition(
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
): McpServerDefinitionData {
  const merged: McpServerDefinitionData = { ...definition };
  if (config.extraArgs.length > 0) {
    merged.args = [...(definition.args ?? []), ...config.extraArgs];
  }
  if (Object.keys(config.extraHeaders).length > 0 || config.authToken) {
    const headers: Record<string, string> = {
      ...(definition.headers ?? {}),
      ...config.extraHeaders,
    };
    if (config.authToken) headers.Authorization = `Bearer ${config.authToken}`;
    merged.headers = headers;
  }
  return merged;
}

function initializeBody(): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'canopy-health-check', version: '1.0.0' },
    },
  };
}

function isAbortLikeError(error: unknown): boolean {
  const name =
    error instanceof Error || isRecord(error) ? error.name : undefined;
  const message =
    error instanceof Error || isRecord(error) ? error.message : undefined;
  return (
    name === 'AbortError' ||
    (typeof message === 'string' && /abort|timeout/i.test(message))
  );
}

function normalizeError(error: unknown, fallbackMessage: string): Error {
  if (error instanceof Error) return error;
  const normalized = new Error(
    isRecord(error) && typeof error.message === 'string'
      ? error.message
      : fallbackMessage,
  );
  if (isRecord(error) && typeof error.name === 'string') {
    normalized.name = error.name;
  }
  return normalized;
}

async function readJsonRpcMessage(
  response: Response,
  phase: 'initialize' | 'tools',
): Promise<McpJsonRpcMessage> {
  try {
    return await readMcpJsonRpcMessage(response);
  } catch (error) {
    if (error instanceof McpToolDiscoveryError) throw error;
    const message = error instanceof Error ? error.message : 'Unknown error';
    throw new McpToolDiscoveryError(
      isAbortLikeError(error)
        ? message
        : `Invalid MCP response body: ${message}`,
      isAbortLikeError(error) ? 'timeout' : 'invalid',
      phase,
    );
  }
}

function requestDeadline(timeoutMs: number): {
  signal: AbortSignal;
  clear: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

async function sendInitializedNotification(
  url: string,
  headers: Record<string, string>,
  safeTarget: SafeHttpTarget,
): Promise<void> {
  const deadline = requestDeadline(10_000);
  try {
    const response = await fetchWithSafeRedirects(
      url,
      headers,
      {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      },
      deadline.signal,
      'tools',
      safeTarget,
    );
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
      throw new McpToolDiscoveryError(
        `HTTP ${String(response.status)}: ${response.statusText}`,
        'tools-http',
        'tools',
        response.status,
      );
    }
  } catch (error) {
    if (error instanceof McpToolDiscoveryError) throw error;
    const message = error instanceof Error ? error.message : 'Unknown error';
    throw new McpToolDiscoveryError(
      message,
      isAbortLikeError(error) ? 'timeout' : 'network',
      'tools',
    );
  } finally {
    deadline.clear();
  }
}

interface JsonRpcHttpResult {
  ok: boolean;
  status: number;
  statusText: string;
  message: Record<string, unknown> | null;
  responseBytes: number;
  safeTarget: SafeHttpTarget;
}

function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  return (
    (family === 4 && PRIVATE_NETWORKS.check(address, 'ipv4')) ||
    (family === 6 && PRIVATE_NETWORKS.check(address, 'ipv6'))
  );
}

function isLoopbackAddress(address: string): boolean {
  const family = isIP(address);
  return (
    (family === 4 && LOOPBACK_NETWORKS.check(address, 'ipv4')) ||
    (family === 6 && LOOPBACK_NETWORKS.check(address, 'ipv6'))
  );
}

function isExplicitLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return normalized === 'localhost' || isLoopbackAddress(normalized);
}

export interface SafeHttpTarget {
  url: URL;
  addresses: PinnedHttpAddress[];
}

async function resolveSafeHttpTarget(
  rawUrl: string,
  phase: 'initialize' | 'tools',
  signal: AbortSignal,
): Promise<SafeHttpTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new McpToolDiscoveryError(
      'MCP endpoint URL is invalid',
      'invalid',
      phase,
    );
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new McpToolDiscoveryError(
      'MCP endpoint must use HTTP(S) without embedded credentials',
      'invalid',
      phase,
    );
  }
  const lookupHostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const onAbort = (): void => {
      reject(normalizeError(signal.reason, 'MCP DNS lookup aborted'));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    void lookup(lookupHostname, { all: true, verbatim: true }).then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(normalizeError(error, 'MCP DNS lookup failed'));
      },
    );
  });
  const explicitlyConfiguredLoopback = isExplicitLoopbackHostname(url.hostname);
  if (
    addresses.length === 0 ||
    addresses.some(
      ({ address }) =>
        isPrivateAddress(address) &&
        !(explicitlyConfiguredLoopback && isLoopbackAddress(address)),
    )
  ) {
    throw new McpToolDiscoveryError(
      'MCP endpoint resolves to a private or reserved network address',
      'invalid',
      phase,
    );
  }
  return {
    url,
    addresses: addresses.map(({ address, family }) => ({
      address,
      family: family === 6 ? 6 : 4,
    })),
  };
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

export async function fetchWithSafeRedirects(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal: AbortSignal,
  phase: 'initialize' | 'tools',
  safeTarget?: SafeHttpTarget,
): Promise<Response> {
  const { response } = await fetchWithSafeRedirectEndpoint(
    url,
    headers,
    body,
    signal,
    phase,
    safeTarget,
  );
  return response;
}

async function fetchWithSafeRedirectEndpoint(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal: AbortSignal,
  phase: 'initialize' | 'tools',
  safeTarget?: SafeHttpTarget,
): Promise<{ response: Response; endpoint: URL }> {
  const target =
    safeTarget ?? (await resolveSafeHttpTarget(url, phase, signal));
  let requestUrl = target.url;
  let redirects = 0;
  const encodedBody = JSON.stringify(body);
  while (true) {
    signal.throwIfAborted();
    noteMcpEgressHost(requestUrl);
    const response = await fetchPinnedHttpResponse(
      requestUrl,
      target.addresses,
      headers,
      encodedBody,
      signal,
    );
    if (!isRedirectStatus(response.status))
      return { response, endpoint: requestUrl };
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => undefined);
    if (!location) return { response, endpoint: requestUrl };
    if (redirects >= MCP_MAX_REDIRECTS) {
      throw new McpToolDiscoveryError(
        `MCP redirect limit of ${String(MCP_MAX_REDIRECTS)} exceeded`,
        'invalid',
        phase,
      );
    }
    let redirectUrl: URL;
    try {
      redirectUrl = new URL(location, requestUrl);
    } catch {
      throw new McpToolDiscoveryError(
        'MCP redirect has an invalid Location header',
        'invalid',
        phase,
      );
    }
    if (
      redirectUrl.origin !== target.url.origin ||
      redirectUrl.username !== '' ||
      redirectUrl.password !== ''
    ) {
      throw new McpToolDiscoveryError(
        'MCP redirect must remain on the configured HTTP(S) origin',
        'invalid',
        phase,
      );
    }
    requestUrl = redirectUrl;
    redirects += 1;
  }
}

async function closeDiscoverySession(
  target: SafeHttpTarget,
  endpoint: URL,
  headers: Record<string, string>,
): Promise<void> {
  const deadline = requestDeadline(MCP_SESSION_CLOSE_TIMEOUT_MS);
  try {
    const cleanupHeaders = new Headers(headers);
    cleanupHeaders.delete('content-length');
    cleanupHeaders.delete('transfer-encoding');
    noteMcpEgressHost(endpoint);
    const response = await fetchPinnedHttpDeleteResponse(
      endpoint,
      target.addresses,
      Object.fromEntries(cleanupHeaders),
      deadline.signal,
    );
    await response.body?.cancel();
  } catch {
    return;
  } finally {
    deadline.clear();
  }
}

async function requestJsonRpc(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs: number,
  phase: 'initialize' | 'tools',
  safeTarget?: SafeHttpTarget,
  onSession?: (target: SafeHttpTarget, endpoint: URL, id: string) => void,
): Promise<JsonRpcHttpResult> {
  const deadline = requestDeadline(timeoutMs);
  try {
    let response: Response;
    let endpoint: URL;
    let target: SafeHttpTarget;
    try {
      target =
        safeTarget ??
        (await resolveSafeHttpTarget(url, phase, deadline.signal));
      ({ response, endpoint } = await fetchWithSafeRedirectEndpoint(
        url,
        headers,
        body,
        deadline.signal,
        phase,
        target,
      ));
    } catch (error) {
      if (error instanceof McpToolDiscoveryError) throw error;
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw new McpToolDiscoveryError(
        message,
        isAbortLikeError(error) ? 'timeout' : 'network',
        phase,
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: response.status,
        statusText: response.statusText,
        message: null,
        responseBytes: 0,
        safeTarget: target,
      };
    }
    const sessionId = response.headers.get('mcp-session-id');
    try {
      if (sessionId) onSession?.(target, endpoint, sessionId);
      const rpcMessage = await readJsonRpcMessage(response, phase);
      return {
        ok: true,
        status: response.status,
        statusText: response.statusText,
        message: rpcMessage.message,
        responseBytes: rpcMessage.bytesRead,
        safeTarget: target,
      };
    } catch (error) {
      await response.body?.cancel().catch(() => undefined);
      throw error;
    }
  } finally {
    deadline.clear();
  }
}

export async function discoverHttpTools(
  definition: McpServerDefinitionData,
): Promise<string[]> {
  if (!definition.url) {
    throw new McpToolDiscoveryError(
      'No URL configured',
      'invalid',
      'initialize',
    );
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: MCP_ACCEPT_HEADER,
    ...(definition.headers ?? {}),
  };
  const url = definition.url;
  const negotiatedHeaders = new Headers(headers);
  negotiatedHeaders.delete('MCP-Protocol-Version');
  let closeSession: (() => Promise<void>) | undefined;
  try {
    const init = await requestJsonRpc(
      url,
      headers,
      initializeBody(),
      30_000,
      'initialize',
      undefined,
      (target, endpoint, id) => {
        negotiatedHeaders.set('mcp-session-id', id);
        closeSession = (): Promise<void> =>
          closeDiscoverySession(
            target,
            endpoint,
            Object.fromEntries(negotiatedHeaders),
          );
      },
    );
    const safeTarget = init.safeTarget;
    if (!init.ok) {
      throw new McpToolDiscoveryError(
        `HTTP ${String(init.status)}: ${init.statusText}`,
        init.status === 401 || init.status === 403 ? 'auth' : 'http',
        'initialize',
        init.status,
      );
    }
    const initData = init.message ?? {};
    if (initData.error) {
      const rpcError = initData.error;
      throw new McpToolDiscoveryError(
        isRecord(rpcError) && typeof rpcError.message === 'string'
          ? rpcError.message
          : JSON.stringify(rpcError),
        'rpc',
        'initialize',
      );
    }
    if (!isRecord(initData.result)) {
      throw new McpToolDiscoveryError(
        'Invalid MCP initialize response — missing result field',
        'invalid',
        'initialize',
      );
    }
    const negotiatedProtocolVersion = initData.result.protocolVersion;
    if (
      typeof negotiatedProtocolVersion !== 'string' ||
      !MCP_SUPPORTED_PROTOCOL_VERSIONS.has(negotiatedProtocolVersion)
    ) {
      throw new McpToolDiscoveryError(
        'MCP server returned an unsupported protocol version',
        'invalid',
        'initialize',
      );
    }
    negotiatedHeaders.set('MCP-Protocol-Version', negotiatedProtocolVersion);
    const sessionHeaders = Object.fromEntries(negotiatedHeaders);
    await sendInitializedNotification(url, sessionHeaders, safeTarget);
    return await listMcpToolNames(async (request, timeoutMs) => {
      const toolsResult = await requestJsonRpc(
        url,
        sessionHeaders,
        request,
        timeoutMs,
        'tools',
        safeTarget,
      );
      if (!toolsResult.ok) {
        throw new McpToolDiscoveryError(
          `HTTP ${String(toolsResult.status)}`,
          'tools-http',
          'tools',
          toolsResult.status,
        );
      }
      return {
        message: toolsResult.message,
        responseBytes: toolsResult.responseBytes,
      };
    }, MCP_DISCOVERY_MAX_RESPONSE_BYTES);
  } finally {
    await closeSession?.();
  }
}

async function readServerMarked(
  serverId: string,
): Promise<{ file: McpServerFile; vaultSlots: McpServerVaultSlots }> {
  const parsed: unknown = JSON.parse(
    await readFile(getMcpServerFilePath(serverId), 'utf8'),
  );
  return {
    file: normalizeMcpServerFile(parsed, serverId),
    vaultSlots: readMcpServerVaultSlots(parsed),
  };
}

export interface McpInProcessProbe {
  readonly definition: McpServerDefinitionData;
  readonly signInUnknown: boolean;
}

export async function inProcessProbeDefinition(
  definition: McpServerDefinitionData,
  baseDefinition: McpServerDefinitionData,
  config: McpServerConfigData,
): Promise<McpInProcessProbe> {
  if (
    definition.url === undefined ||
    new URL(definition.url).protocol !== 'https:' ||
    config.authToken
  )
    return { definition, signInUnknown: false };
  let revision: string;
  try {
    revision = await readMcpOAuthTokenRevision(baseDefinition, config.id);
  } catch (error) {
    if (error instanceof McpOAuthFactsUnavailableError)
      return { definition, signInUnknown: true };
    throw error;
  }
  if (revision !== 'missing') throw mcpOAuthProbeUnavailableError();
  return { definition, signInUnknown: false };
}

export function refuseUnattachedAuthVerdict(
  probe: McpInProcessProbe,
  status: McpServerHealthCheckResult['status'],
): void {
  if (probe.signInUnknown && status === 'needs_auth')
    throw mcpOAuthProbeUnavailableError();
}

type McpConnectionTestRoute = (
  serverId: string,
  configId: string,
) => Promise<unknown>;

let connectionTestRoute: McpConnectionTestRoute | null = null;

export function setMcpConnectionTestRoute(
  route: McpConnectionTestRoute | null,
): void {
  connectionTestRoute = route;
}

async function standaloneHttpHandler(
  definition: McpServerDefinitionData,
): Promise<McpHttpAuthHandler> {
  const preferences = await readPreferencesFile();
  return getMcpHttpAuthDefault(
    definition,
    await readMcpAccountIndexEntry(definition.id),
    preferences.mcpHttpAuthDefaultHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER,
  );
}

function entryIsStale(
  entry: McpServerToolsCacheEntry | undefined,
  nowMs: number,
): boolean {
  if (!entry) return true;
  const discoveredAt = Date.parse(entry.discoveredAt);
  return (
    !Number.isFinite(discoveredAt) ||
    nowMs - discoveredAt >= MCP_TOOLS_MAX_AGE_MS
  );
}

export async function refreshStaleMcpTools(): Promise<void> {
  const now = new Date();
  let read: McpServerIndexRead;
  try {
    read = await readMcpServerIndexFromDaemon();
  } catch (error) {
    if (isMcpServerReadRefusal(error)) return;
    logMainProcessWarn('MCP tool refresh skipped', {
      reason: 'failed',
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (read.state === 'unusable') {
    logMainProcessWarn('MCP tool refresh skipped', { reason: read.state });
    return;
  }
  const index = read.index;
  if (index.servers.some((indexed) => indexed.type === 'http'))
    await waitForFirstMcpOAuthSeedAttempt();
  const cache = await readMcpToolsCache();
  for (const indexed of index.servers) {
    if (indexed.type !== 'http') continue;
    try {
      const { file, vaultSlots } = await readServerMarked(indexed.id);
      const config =
        file.server.configs.find((entry) => entry.enabled) ??
        file.server.configs[0];
      if (!config || !config.enabled) continue;
      const handler = await standaloneHttpHandler(file.server.definition);
      const oauthRevision = await readMcpOAuthToolsCacheRevision(
        file.server.definition,
        config,
        handler,
        vaultSlots,
      );
      if (
        !entryIsStale(
          cache.entries[cacheKey(indexed.id, config.id)]?.sourceFingerprint ===
            (await mcpToolsSourceFingerprint(
              file.server.definition,
              config,
              oauthRevision,
              vaultSlots,
            ))
            ? cache.entries[cacheKey(indexed.id, config.id)]
            : undefined,
          now.getTime(),
        )
      ) {
        continue;
      }
      await connectionTestRoute?.(indexed.id, config.id);
    } catch {}
  }
}
