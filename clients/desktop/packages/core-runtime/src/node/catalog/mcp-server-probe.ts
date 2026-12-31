// eslint-disable-next-line admitted-writers/no-unadmitted-write -- spawns stdio MCP servers for probes and PATH lookups, never writes collections; remove when readCollectionMcpRefs moves to collection-store.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import * as fs from 'node:fs/promises';
import { request as httpRequest, type Agent } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import {
  flattenMcpServerRows,
  mcpHttpAuthTargetKey,
  mergeAccountMcpInventory,
  NO_MCP_SERVER_VAULT_SLOTS,
  type McpHttpAuthHandler,
  type McpHttpAuthTarget,
  type McpServerConfigData,
  type McpServerData,
  type McpServerDefinitionData,
  type McpServerIndexEntry,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import type {
  CatalogDetectedMcpServerInfo,
  CatalogMcpServerDetectedListResult,
  CatalogMcpServerDetectedSelections,
  CatalogMcpServerHealthCheckResult,
  CatalogMcpServerHealthReport,
  CatalogMcpServerStatusListEntry,
  CatalogMcpServerTestConnectionResult,
  CatalogMcpServerToolsCacheEntry,
  CanopyJsonValue,
  McpAccountReauthReport,
} from '@canopy/protocol/canopy-core';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { directAgentFor } from '../direct-agent';
import type {
  McpOAuthAttachOptions,
  McpOAuthDaemonEvent,
  McpOAuthDeviceVerifyOutcome,
} from '../mcp-oauth/daemon-custody';
import {
  McpOAuthAttachUnavailableError,
  McpOAuthRefreshUnavailable,
} from '../mcp-oauth/errors';
import {
  mcpOAuthAuthStatusForDefinition,
  type McpOAuthStatusFacts,
  type McpOAuthStatusSubject,
} from '../mcp-oauth/status';
import { mcpOAuthStatusBindingForDefinition } from '../mcp-oauth/subject';
import { truncateMcpOAuthText } from '../mcp-oauth/text';
import {
  computeMcpToolsSourceFingerprint,
  withoutLegacyMcpToolsCacheEntries,
  type FindMcpAccountConnection,
} from './mcp-server-fingerprint';
import {
  MCP_ACCOUNT_PROBE_CONFIG_REQUIRED_MESSAGE,
  MCP_ACCOUNT_PROBE_REROUTED_MESSAGE,
  MCP_ACCOUNT_PROBE_SIGN_IN_MESSAGE,
  MCP_ACCOUNT_PROBE_UNAVAILABLE_MESSAGE,
  McpAccountProbeRefusedError,
  type McpAccountProbeCustody,
  type McpAccountProbePort,
  type McpAccountProbeSend,
  type McpAccountStatusRead,
} from './mcp-account-probe';
import {
  getMcpHttpAuthDefault,
  McpConfigNotFoundError,
  McpServerSecretsUnavailableError,
  type McpProcessFileLock,
  type McpServerDiskRepository,
} from './mcp-server-repository';
import {
  areMcpServerArgsSafe,
  isMcpServerCommandSafe,
  mcpServerCommandRefusalMessage,
  mcpServerConfigHasAuthToken,
  SAFE_MCP_SERVER_ID_RE,
  sanitizeMcpServerEnvVars,
} from './mcp-server-security';

export const MCP_ACCEPT_HEADER = 'application/json, text/event-stream';
export const MCP_PROTOCOL_VERSION = '2025-06-18';
const MCP_SUPPORTED_PROTOCOL_VERSIONS = new Set([
  MCP_PROTOCOL_VERSION,
  '2025-03-26',
  '2024-11-05',
]);
export const MCP_DISCOVERY_MAX_RESPONSE_BYTES = 1024 * 1024;
export const MCP_DISCOVERY_MAX_TOOLS = 10_000;
export const MCP_DISCOVERY_MAX_TOOL_NAME_BYTES = 1024;
export const MCP_DISCOVERY_MAX_TOOL_PAGES = 100;
export const MCP_DISCOVERY_MAX_TOOLS_DURATION_MS = 60_000;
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

export class McpProbeDiscoveryError extends Error {
  constructor(
    message: string,
    readonly kind:
      | 'invalid'
      | 'timeout'
      | 'network'
      | 'auth'
      | 'http'
      | 'rpc'
      | 'tools-http',
    readonly phase: 'initialize' | 'tools',
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = 'McpToolDiscoveryError';
  }
}

interface PinnedHttpAddress {
  address: string;
  family: 4 | 6;
}

interface SafeHttpTarget {
  url: URL;
  addresses: PinnedHttpAddress[];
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

function requestDeadline(
  timeoutMs: number,
  caller?: AbortSignal,
): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: caller
      ? AbortSignal.any([caller, controller.signal])
      : controller.signal,
    clear: () => clearTimeout(timer),
  };
}

export async function resolveSafeMcpHttpTarget(
  rawUrl: string,
  phase: 'initialize' | 'tools',
  signal: AbortSignal,
): Promise<SafeHttpTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new McpProbeDiscoveryError(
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
    throw new McpProbeDiscoveryError(
      'MCP endpoint must use HTTP(S) without embedded credentials',
      'invalid',
      phase,
    );
  }
  const lookupHostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = await new Promise<LookupAddress[]>((resolveDns, reject) => {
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
        resolveDns(result);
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
    throw new McpProbeDiscoveryError(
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

interface PinnedRequestOptions {
  method: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  lookup: LookupFunction;
  autoSelectFamily: boolean;
  agent: Agent;
}

function requestPinnedHttpResponse(
  url: URL,
  addresses: PinnedHttpAddress[],
  method: 'POST' | 'DELETE',
  headers: Record<string, string>,
  body: string | undefined,
  signal: AbortSignal,
): Promise<Response> {
  return new Promise((resolveResponse, reject) => {
    if (addresses.length === 0) {
      reject(new Error('HTTP endpoint has no validated network address'));
      return;
    }
    const pinnedLookup: LookupFunction = (
      _hostname,
      options,
      callback,
    ): void => {
      if (options.all) {
        callback(null, addresses);
        return;
      }
      const address =
        addresses.find((candidate) => candidate.family === options.family) ??
        addresses[0];
      callback(null, address.address, address.family);
    };
    const requestOptions: PinnedRequestOptions = {
      method,
      headers,
      signal,
      lookup: pinnedLookup,
      autoSelectFamily: true,
      agent: directAgentFor(url),
    };
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      requestOptions,
      (incoming) => {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(name, item);
          } else if (value !== undefined) {
            responseHeaders.set(name, value);
          }
        }
        const status = incoming.statusCode ?? 500;
        const bodyless = status === 204 || status === 205 || status === 304;
        if (bodyless) incoming.on('error', reject).resume();
        let streamClosed = false;
        let onAbort: (() => void) | undefined;
        const cleanupAbort = (): void => {
          if (onAbort) {
            signal.removeEventListener('abort', onAbort);
            onAbort = undefined;
          }
        };
        const responseBody = bodyless
          ? null
          : new ReadableStream<Uint8Array>({
              start(controller): void {
                onAbort = (): void => {
                  if (streamClosed) return;
                  streamClosed = true;
                  cleanupAbort();
                  const reason = normalizeError(
                    signal.reason,
                    'Request aborted',
                  );
                  if (reason.name === 'Error') reason.name = 'AbortError';
                  incoming.destroy();
                  req.destroy();
                  controller.error(reason);
                };
                if (signal.aborted) {
                  onAbort();
                  return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
                incoming.on('data', (chunk: Buffer): void => {
                  if (streamClosed) return;
                  controller.enqueue(chunk);
                });
                incoming.on('end', (): void => {
                  if (streamClosed) return;
                  streamClosed = true;
                  cleanupAbort();
                  controller.close();
                });
                incoming.on('error', (error): void => {
                  if (streamClosed) return;
                  streamClosed = true;
                  cleanupAbort();
                  controller.error(error);
                });
                incoming.on('close', (): void => {
                  if (streamClosed) return;
                  streamClosed = true;
                  cleanupAbort();
                  controller.close();
                });
              },
              cancel(): void {
                streamClosed = true;
                cleanupAbort();
                incoming.destroy();
                req.destroy();
              },
            });
        resolveResponse(
          new Response(responseBody, {
            status,
            statusText: incoming.statusMessage,
            headers: responseHeaders,
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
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

async function fetchWithSafeRedirects(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal: AbortSignal,
  phase: 'initialize' | 'tools',
  safeTarget?: SafeHttpTarget,
  send?: McpAccountProbeSend,
): Promise<{ response: Response; endpoint: URL; target: SafeHttpTarget }> {
  if (send) {
    let endpoint: URL;
    try {
      endpoint = new URL(url);
    } catch {
      throw new McpProbeDiscoveryError(
        'MCP endpoint URL is invalid',
        'invalid',
        phase,
      );
    }
    signal.throwIfAborted();
    const response = await send(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    return { response, endpoint, target: { url: endpoint, addresses: [] } };
  }
  const target =
    safeTarget ?? (await resolveSafeMcpHttpTarget(url, phase, signal));
  let requestUrl = target.url;
  let redirects = 0;
  const encodedBody = JSON.stringify(body);
  while (true) {
    signal.throwIfAborted();
    const response = await requestPinnedHttpResponse(
      requestUrl,
      target.addresses,
      'POST',
      headers,
      encodedBody,
      signal,
    );
    if (!isRedirectStatus(response.status)) {
      return { response, endpoint: requestUrl, target };
    }
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => undefined);
    if (!location) return { response, endpoint: requestUrl, target };
    if (redirects >= MCP_MAX_REDIRECTS) {
      throw new McpProbeDiscoveryError(
        `MCP redirect limit of ${String(MCP_MAX_REDIRECTS)} exceeded`,
        'invalid',
        phase,
      );
    }
    let redirectUrl: URL;
    try {
      redirectUrl = new URL(location, requestUrl);
    } catch {
      throw new McpProbeDiscoveryError(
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
      throw new McpProbeDiscoveryError(
        'MCP redirect must remain on the configured HTTP(S) origin',
        'invalid',
        phase,
      );
    }
    requestUrl = redirectUrl;
    redirects += 1;
  }
}

function assertBoundedContentLength(
  response: Response,
  maxBytes: number,
): void {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error(`MCP response exceeds ${String(maxBytes)} bytes`);
    }
  }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bytesRead: number }> {
  assertBoundedContentLength(response, maxBytes);
  const reader = response.body?.getReader();
  if (!reader) return { text: '', bytesRead: 0 };
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          throw new Error(`MCP response exceeds ${String(maxBytes)} bytes`);
        }
        chunks.push(value);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const combined = Buffer.concat(chunks);
  return { text: combined.toString('utf8'), bytesRead: totalBytes };
}

function isMatchingJsonRpcResponse(
  value: unknown,
  expectedId: number | string | undefined,
): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (!('result' in value) && !('error' in value)) return false;
  if (typeof value.method === 'string') return false;
  if (expectedId !== undefined && value.id !== expectedId) return false;
  return true;
}

function extractMatchingSseJsonRpc(
  dataLines: readonly string[],
  expectedId: number | string | undefined,
): Record<string, unknown> | null {
  if (dataLines.length === 0) return null;
  const payload = dataLines.join('\n').trim();
  if (!payload) return null;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (isMatchingJsonRpcResponse(parsed, expectedId)) {
      return parsed;
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (isMatchingJsonRpcResponse(item, expectedId)) {
          return item;
        }
      }
    }
  } catch {}
  return null;
}

async function readSseJsonRpcResponse(
  response: Response,
  maxBytes: number,
  expectedId: number | string | undefined,
): Promise<{ message: Record<string, unknown> | null; bytesRead: number }> {
  assertBoundedContentLength(response, maxBytes);
  const reader = response.body?.getReader();
  if (!reader) return { message: null, bytesRead: 0 };
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  let totalBytes = 0;

  const processLine = (line: string): Record<string, unknown> | null => {
    if (line.length === 0) {
      const matched = extractMatchingSseJsonRpc(dataLines, expectedId);
      dataLines = [];
      return matched;
    }
    if (line.startsWith('data:')) {
      const rest = line.slice(5);
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
    }
    return null;
  };

  const drainLines = (final: boolean): Record<string, unknown> | null => {
    let cursor = 0;
    while (cursor < buffer.length) {
      const lf = buffer.indexOf('\n', cursor);
      const cr = buffer.indexOf('\r', cursor);
      let lineEnd: number;
      let nextCursor: number;
      if (cr !== -1 && (lf === -1 || cr < lf)) {
        if (cr === buffer.length - 1 && !final) {
          break;
        }
        lineEnd = cr;
        nextCursor =
          cr + 1 < buffer.length && buffer[cr + 1] === '\n' ? cr + 2 : cr + 1;
      } else if (lf !== -1) {
        lineEnd = lf;
        nextCursor = lf + 1;
      } else {
        break;
      }
      const line = buffer.slice(cursor, lineEnd);
      cursor = nextCursor;
      const matched = processLine(line);
      if (matched) return matched;
    }
    buffer = buffer.slice(cursor);
    if (final) {
      if (buffer.length > 0) {
        const matched = processLine(buffer);
        buffer = '';
        if (matched) return matched;
      }
      const matched = extractMatchingSseJsonRpc(dataLines, expectedId);
      dataLines = [];
      return matched;
    }
    return null;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          throw new Error(`MCP response exceeds ${String(maxBytes)} bytes`);
        }
        buffer += decoder.decode(value, { stream: true });
      }
      if (done) {
        buffer += decoder.decode();
      }
      const matched = drainLines(done);
      if (matched) {
        return { message: matched, bytesRead: totalBytes };
      }
      if (done) {
        return { message: null, bytesRead: totalBytes };
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function readMcpJsonRpcResponse(
  response: Response,
  phase: 'initialize' | 'tools',
  expectedId?: number | string,
): Promise<{ message: Record<string, unknown> | null; bytesRead: number }> {
  try {
    const contentType = (
      response.headers.get('content-type') ?? ''
    ).toLowerCase();
    if (contentType.includes('text/event-stream')) {
      return await readSseJsonRpcResponse(
        response,
        MCP_DISCOVERY_MAX_RESPONSE_BYTES,
        expectedId,
      );
    }
    const { text, bytesRead } = await readBoundedText(
      response,
      MCP_DISCOVERY_MAX_RESPONSE_BYTES,
    );
    const trimmed = text.trim();
    if (!trimmed) return { message: null, bytesRead };
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed)) {
      throw new Error('MCP response is not a JSON object');
    }
    return { message: parsed, bytesRead };
  } catch (error) {
    if (error instanceof McpProbeDiscoveryError) throw error;
    const message = error instanceof Error ? error.message : 'Unknown error';
    throw new McpProbeDiscoveryError(
      isAbortLikeError(error)
        ? message
        : `Invalid MCP response body: ${message}`,
      isAbortLikeError(error) ? 'timeout' : 'invalid',
      phase,
    );
  }
}

interface McpToolsPage {
  readonly message: Readonly<Record<string, unknown>> | null;
  readonly responseBytes: number;
}

type McpToolsPageRequest = (
  request: { jsonrpc: '2.0'; id: number; method: 'tools/list'; params: object },
  timeoutMs: number,
) => Promise<McpToolsPage>;

async function listMcpToolNames(
  requestPage: McpToolsPageRequest,
  maxResponseBytes: number,
): Promise<string[]> {
  const toolNames: string[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let requestId = 2;
  let totalResponseBytes = 0;
  let pageCount = 0;
  const toolsDeadline = Date.now() + MCP_DISCOVERY_MAX_TOOLS_DURATION_MS;
  do {
    if (
      pageCount >= MCP_DISCOVERY_MAX_TOOL_PAGES ||
      Date.now() >= toolsDeadline
    ) {
      throw new McpProbeDiscoveryError(
        'MCP tools pagination exceeded its request or duration limit',
        'timeout',
        'tools',
      );
    }
    pageCount += 1;
    const page = await requestPage(
      {
        jsonrpc: '2.0',
        id: requestId,
        method: 'tools/list',
        params: cursor ? { cursor } : {},
      },
      Math.min(10_000, Math.max(1, toolsDeadline - Date.now())),
    );
    requestId += 1;
    totalResponseBytes += page.responseBytes;
    if (totalResponseBytes > maxResponseBytes) {
      throw new McpProbeDiscoveryError(
        `MCP tools responses exceed ${String(maxResponseBytes)} bytes`,
        'invalid',
        'tools',
      );
    }
    const toolsData = page.message ?? {};
    if (toolsData.error) {
      const rpcError = toolsData.error;
      throw new McpProbeDiscoveryError(
        isRecord(rpcError) && typeof rpcError.message === 'string'
          ? rpcError.message
          : JSON.stringify(rpcError),
        'rpc',
        'tools',
      );
    }
    if (!('result' in toolsData)) {
      throw new McpProbeDiscoveryError(
        'Invalid MCP tools response — missing result or error field',
        'invalid',
        'tools',
      );
    }
    const result = toolsData.result;
    if (!isRecord(result) || !Array.isArray(result.tools)) {
      throw new McpProbeDiscoveryError(
        'Invalid MCP tools response — missing tools array',
        'invalid',
        'tools',
      );
    }
    const tools = result.tools;
    if (toolNames.length + tools.length > MCP_DISCOVERY_MAX_TOOLS) {
      throw new McpProbeDiscoveryError(
        `MCP tools response exceeds ${String(MCP_DISCOVERY_MAX_TOOLS)} tools`,
        'invalid',
        'tools',
      );
    }
    toolNames.push(
      ...tools.map((tool) => {
        const name =
          isRecord(tool) && typeof tool.name === 'string' ? tool.name : '';
        if (Buffer.byteLength(name) > MCP_DISCOVERY_MAX_TOOL_NAME_BYTES) {
          throw new McpProbeDiscoveryError(
            `MCP tool name exceeds ${String(MCP_DISCOVERY_MAX_TOOL_NAME_BYTES)} bytes`,
            'invalid',
            'tools',
          );
        }
        return name;
      }),
    );
    const nextCursor = result.nextCursor;
    if (nextCursor === undefined || nextCursor === null) {
      cursor = undefined;
    } else if (typeof nextCursor !== 'string' || nextCursor.length === 0) {
      throw new McpProbeDiscoveryError(
        'Invalid MCP tools response — nextCursor must be a non-empty string',
        'invalid',
        'tools',
      );
    } else if (seenCursors.has(nextCursor)) {
      throw new McpProbeDiscoveryError(
        'Invalid MCP tools response — repeated nextCursor',
        'invalid',
        'tools',
      );
    } else {
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
  } while (cursor);
  return toolNames.filter((name) => name.length > 0);
}

function mergeConfigIntoDefinition(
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

function encodeMcpMessage(message: Record<string, unknown>): string {
  return `${JSON.stringify(message)}\n`;
}

function parseMcpMessages(buffer: Buffer): {
  messages: { message: Record<string, unknown>; bytes: number }[];
  remaining: Buffer;
} {
  const messages: { message: Record<string, unknown>; bytes: number }[] = [];
  let remaining = buffer;
  for (
    let end = remaining.indexOf(0x0a);
    end !== -1;
    end = remaining.indexOf(0x0a)
  ) {
    const line = remaining.subarray(0, end).toString('utf8').trim();
    remaining = remaining.subarray(end + 1);
    if (line.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) {
        messages.push({ message: parsed, bytes: end + 1 });
      }
    } catch {}
  }
  return { messages, remaining };
}

function healthFromConnectionTest(
  result: CatalogMcpServerTestConnectionResult,
  probeStartedAt?: string,
): CatalogMcpServerHealthCheckResult {
  const authFailure =
    result.message === 'Authentication failed' ||
    (result.message === 'MCP tools/list failed' &&
      (result.error?.startsWith('HTTP 401') === true ||
        result.error?.startsWith('HTTP 403') === true));
  return {
    serverId: result.serverId,
    ...(result.configId ? { configId: result.configId } : {}),
    status: result.success
      ? 'healthy'
      : authFailure
        ? 'needs_auth'
        : result.endpointReachable
          ? 'healthy'
          : 'unhealthy',
    message: result.message,
    ...(result.responseTime !== undefined
      ? { responseTime: result.responseTime }
      : {}),
    checkedAt: new Date().toISOString(),
    ...(probeStartedAt !== undefined ? { probeStartedAt } : {}),
  };
}

interface ToolsCacheFile {
  version: 1;
  entries: Record<string, CatalogMcpServerToolsCacheEntry>;
}

function normalizeToolsCache(value: unknown): ToolsCacheFile {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.entries)) {
    return { version: 1, entries: {} };
  }
  const entries: Record<string, CatalogMcpServerToolsCacheEntry> = {};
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

function resolveHttpAuthHandlerForSelection(
  selections: CatalogMcpServerDetectedSelections,
  target: McpHttpAuthTarget,
  defaultHandler: McpHttpAuthHandler,
): { handler: McpHttpAuthHandler; source: 'default' | 'override' } {
  const preferences = selections.mcpHttpAuthPreferences;
  if (!preferences || preferences.length === 0) {
    return { handler: defaultHandler, source: 'default' };
  }
  const key = mcpHttpAuthTargetKey(target);
  for (let index = preferences.length - 1; index >= 0; index -= 1) {
    const preference = preferences[index];
    if (mcpHttpAuthTargetKey(preference.target) !== key) continue;
    return { handler: preference.handler, source: 'override' };
  }
  return { handler: defaultHandler, source: 'default' };
}

export interface McpProbeUserEnvironment {
  findCommand(
    command: string,
  ): Promise<{ readonly found: boolean; readonly hint?: string }>;
  serverEnvironment(
    serverEnv: Readonly<Record<string, string>>,
  ): Promise<Record<string, string>>;
}

export interface McpServerProbeOAuthPort {
  attachReadsStore(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
  ): boolean;
  revisionOf(serverId: string, configId: string): Promise<string>;
  statusFor(
    items: readonly McpOAuthStatusSubject[],
  ): Promise<readonly McpOAuthStatusFacts[]>;
  attach(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    options?: McpOAuthAttachOptions,
  ): Promise<McpServerDefinitionData>;
}

interface StoredSignInStatus {
  readonly authStatus: CatalogMcpServerStatusListEntry['configs'][number]['authStatus'];
  readonly canRefresh?: boolean;
  readonly expiresAt?: string;
  readonly authErrorRevision?: string;
  readonly lastError?: string;
  readonly secureStorageFailure?: CanopyJsonValue;
}

interface ProbeAttach extends McpOAuthAttachOptions {
  readonly keepRefreshUnavailable?: boolean;
}

export interface McpServerProbeServiceOptions {
  readonly platform?: PlatformOperatingSystem;
  readonly withProcessFileLock?: McpProcessFileLock;
  readonly findAccountConnection?: FindMcpAccountConnection;
  readonly userEnvironment?: McpProbeUserEnvironment;
  readonly accountMcpProbe?: McpAccountProbePort;
  readonly oauth?: McpServerProbeOAuthPort;
}

function withTokenPresence(
  config: McpServerConfigData,
  vaultSlots: McpServerVaultSlots,
): McpServerConfigData {
  return !config.authToken && mcpServerConfigHasAuthToken(config, vaultSlots)
    ? { ...config, authToken: 'set' }
    : config;
}

interface RoutedServer {
  readonly server: McpServerData;
  readonly vaultSlots: McpServerVaultSlots;
  readonly indexEntry?: Pick<
    McpServerIndexEntry,
    'scope' | 'authHandler' | 'accountConnectionId'
  >;
  readonly handler?: McpHttpAuthHandler;
}

interface ResolvedProbeDefinition {
  baseDefinition: McpServerDefinitionData;
  baseConfig?: McpServerConfigData;
  baseVaultSlots?: McpServerVaultSlots;
  definition: McpServerDefinitionData;
  envVars: Record<string, string>;
  config?: McpServerConfigData;
  send?: McpAccountProbeSend;
  probedCustody?: McpAccountProbeCustody;
  accountConnectionId?: string;
  accountConnectionRevision?: string;
  handler?: McpHttpAuthHandler;
}

export class McpServerProbeService {
  private readonly endpointHealth = new Map<
    string,
    {
      readonly result: CatalogMcpServerHealthCheckResult;
      readonly accountId?: string;
    }
  >();
  private readonly endpointHealthGenerations = new Map<string, number>();
  private readonly healthClearedAt = new Map<string, number>();
  private allHealthClearedAt = -Infinity;
  private toolsCacheQueue: Promise<void> = Promise.resolve();
  private readonly platform: PlatformOperatingSystem;
  private readonly withProcessFileLock: McpProcessFileLock | undefined;
  private readonly findAccountConnection: FindMcpAccountConnection | undefined;
  private readonly userEnvironment: McpProbeUserEnvironment | undefined;
  private readonly accountMcpProbe: McpAccountProbePort | undefined;
  private readonly oauth: McpServerProbeOAuthPort | undefined;

  constructor(
    private readonly repository: McpServerDiskRepository,
    options?: McpServerProbeServiceOptions,
  ) {
    this.platform = options?.platform ?? 'darwin';
    this.withProcessFileLock = options?.withProcessFileLock;
    this.findAccountConnection = options?.findAccountConnection;
    this.userEnvironment = options?.userEnvironment;
    this.accountMcpProbe = options?.accountMcpProbe;
    this.oauth = options?.oauth;
  }

  healthStatus(serverId: string): string | undefined {
    const recorded = this.endpointHealth.get(serverId);
    return recorded && recorded.accountId === undefined
      ? recorded.result.status
      : undefined;
  }

  private async attachOAuth(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    attach: ProbeAttach | undefined,
  ): Promise<McpServerDefinitionData> {
    if (!this.oauth) return definition;
    try {
      return await this.oauth.attach(definition, config, attach);
    } catch (error) {
      if (
        error instanceof McpOAuthRefreshUnavailable &&
        !attach?.keepRefreshUnavailable
      )
        throw new McpOAuthAttachUnavailableError();
      throw error;
    }
  }

  private async toolsCacheRevision(
    serverId: string,
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    vaultSlots: McpServerVaultSlots,
    handler: McpHttpAuthHandler,
    observed?: string,
  ): Promise<string> {
    if (
      !this.oauth ||
      handler !== 'canopy' ||
      !this.oauth.attachReadsStore(
        definition,
        withTokenPresence(config, vaultSlots),
      )
    )
      return 'missing';
    if (observed !== undefined) return observed;
    try {
      return await this.oauth.revisionOf(serverId, config.id);
    } catch {
      throw new McpOAuthAttachUnavailableError();
    }
  }

  private async attachedCredentialCurrent(
    serverId: string,
    configId: string | undefined,
    observed: string | undefined,
  ): Promise<boolean> {
    if (!this.oauth || observed === undefined || configId === undefined)
      return true;
    try {
      return (await this.oauth.revisionOf(serverId, configId)) === observed;
    } catch {
      return false;
    }
  }

  getHealthGeneration(serverId: string): number {
    return this.endpointHealthGenerations.get(serverId) ?? 0;
  }

  recordHealth(
    result: CatalogMcpServerHealthCheckResult,
    expectedGeneration?: number,
    accountId?: string,
  ): boolean {
    if (
      expectedGeneration !== undefined &&
      this.getHealthGeneration(result.serverId) !== expectedGeneration
    ) {
      return false;
    }
    this.endpointHealth.set(
      result.serverId,
      accountId === undefined ? { result } : { result, accountId },
    );
    return true;
  }

  private async accountEntryVisible(
    entryAccountId: string | undefined,
    boundAccountId: string | undefined,
  ): Promise<boolean> {
    if (entryAccountId === undefined) return true;
    if (!this.accountMcpProbe || boundAccountId?.trim() !== entryAccountId)
      return false;
    return (await this.accountMcpProbe.custody())?.accountId === entryAccountId;
  }

  private async visibleHealth(
    serverId: string,
    boundAccountId: string | undefined,
  ): Promise<CatalogMcpServerHealthCheckResult | undefined> {
    const recorded = this.endpointHealth.get(serverId);
    if (!recorded) return undefined;
    return (await this.accountEntryVisible(recorded.accountId, boundAccountId))
      ? recorded.result
      : undefined;
  }

  private async recordProbeHealth(
    result: CatalogMcpServerHealthCheckResult,
    expectedGeneration: number,
    probedCustody: McpAccountProbeCustody | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly accountProbeStale?: true }> {
    if (probedCustody === undefined) {
      this.recordHealth(result, expectedGeneration);
      return {};
    }
    if (!(await this.accountCustodyStillHeld(probedCustody)))
      return { accountProbeStale: true };
    if (signal?.aborted) return {};
    this.recordHealth(result, expectedGeneration, probedCustody.accountId);
    return {};
  }

  private async accountCustodyStillHeld(
    probedCustody: McpAccountProbeCustody,
  ): Promise<boolean> {
    const custody = await this.accountMcpProbe?.custody();
    return (
      custody?.accountId === probedCustody.accountId &&
      custody.credentialGeneration === probedCustody.credentialGeneration
    );
  }

  noteSignInChange(event: McpOAuthDaemonEvent): void {
    if (event.kind === 'resync') {
      for (const serverId of new Set([
        ...this.endpointHealth.keys(),
        ...this.endpointHealthGenerations.keys(),
      ]))
        this.clearHealthForServer(serverId);
      this.allHealthClearedAt = Date.now();
      return;
    }
    if (
      event.reason === 'refreshed' ||
      event.reason === 'errored' ||
      event.reason === 'invalidated'
    ) {
      this.endpointHealth.delete(event.serverId);
      return;
    }
    this.clearHealthForServer(event.serverId);
  }

  async recordReportedHealth(
    report: CatalogMcpServerHealthReport,
    expectedAccountId?: string,
  ): Promise<boolean> {
    const { serverId, configId, status, startedAt } = report;
    const generation = this.getHealthGeneration(serverId);
    const startedAtMs = Date.parse(startedAt);
    const isLatest = (): boolean => {
      const recorded = this.endpointHealth.get(serverId)?.result;
      const recordedAt =
        typeof recorded?.['probeStartedAt'] === 'string'
          ? recorded['probeStartedAt']
          : recorded?.checkedAt;
      return (
        startedAtMs > this.allHealthClearedAt &&
        startedAtMs > (this.healthClearedAt.get(serverId) ?? -Infinity) &&
        (recordedAt === undefined || startedAtMs > Date.parse(recordedAt))
      );
    };
    let handler: McpHttpAuthHandler;
    try {
      const { server } = await this.repository.readServerRaw(serverId);
      if (
        !server.configs.some((entry) => entry.id === configId && entry.enabled)
      )
        return false;
      handler = getMcpHttpAuthDefault(
        server.definition,
        await this.repository.readAccountRoutingEntry(serverId),
        await this.repository.readDefaultHttpAuthHandler(),
      );
    } catch {
      return false;
    }
    const accountId =
      handler === 'account'
        ? (await this.accountMcpProbe?.custody())?.accountId
        : undefined;
    if (
      (handler === 'account' &&
        (accountId === undefined || accountId !== expectedAccountId)) ||
      !isLatest()
    )
      return false;
    return this.recordHealth(
      {
        serverId,
        configId,
        status,
        message:
          status === 'healthy'
            ? 'Server is responding'
            : status === 'needs_auth'
              ? 'Sign-in is required'
              : 'Tool discovery failed',
        checkedAt: new Date().toISOString(),
        probeStartedAt: startedAt,
      },
      generation,
      accountId,
    );
  }

  clearHealthForServer(serverId: string): void {
    this.endpointHealth.delete(serverId);
    this.healthClearedAt.set(serverId, Date.now());
    this.endpointHealthGenerations.set(
      serverId,
      this.getHealthGeneration(serverId) + 1,
    );
  }

  private async resolveDefinitionForTest(
    serverId: string,
    configId?: string,
    account?: {
      readonly expectedAccountId?: string;
      signal?: AbortSignal;
      readonly attach?: ProbeAttach;
    },
  ): Promise<ResolvedProbeDefinition> {
    const selectConfig = (
      configs: readonly McpServerConfigData[],
    ): McpServerConfigData | undefined =>
      configId
        ? configs.find((candidate) => candidate.id === configId)
        : (configs.find((candidate) => candidate.enabled) ?? configs[0]);
    const routeOf = async (
      server: McpServerData,
      vaultSlots: McpServerVaultSlots,
    ): Promise<RoutedServer> => {
      if (server.definition.type !== 'http') return { server, vaultSlots };
      const indexEntry = await this.repository.readAccountRoutingEntry(
        server.definition.id,
      );
      const handler = getMcpHttpAuthDefault(
        server.definition,
        indexEntry,
        await this.repository.readDefaultHttpAuthHandler(),
      );
      return indexEntry === undefined
        ? { server, vaultSlots, handler }
        : { server, vaultSlots, indexEntry, handler };
    };
    const readRouted = async (): Promise<RoutedServer> => {
      const {
        file: { server },
        vaultSlots,
      } = await this.repository.readServerRawMarked(serverId);
      return routeOf(server, vaultSlots);
    };
    const probeThroughAccount = async ({
      server,
      vaultSlots,
      indexEntry,
    }: RoutedServer): Promise<ResolvedProbeDefinition> => {
      const baseDefinition = server.definition;
      const config = selectConfig(server.configs);
      if (!config)
        throw new McpAccountProbeRefusedError(
          MCP_ACCOUNT_PROBE_CONFIG_REQUIRED_MESSAGE,
        );
      if (!this.accountMcpProbe)
        throw new McpAccountProbeRefusedError(
          MCP_ACCOUNT_PROBE_UNAVAILABLE_MESSAGE,
        );
      const route = await this.accountMcpProbe.resolve(
        {
          ...(baseDefinition.curated?.key !== undefined
            ? { curatedKey: baseDefinition.curated.key }
            : {}),
          ...(indexEntry?.accountConnectionId !== undefined
            ? { accountConnectionId: indexEntry.accountConnectionId }
            : {}),
          configId: config.id,
        },
        {
          ...(account?.expectedAccountId !== undefined
            ? { expectedAccountId: account.expectedAccountId }
            : {}),
          ...(account?.signal ? { signal: account.signal } : {}),
        },
      );
      if (route.kind === 'refused')
        throw new McpAccountProbeRefusedError(
          route.message,
          route.signInRequired === true,
        );
      return {
        baseDefinition,
        baseConfig: config,
        baseVaultSlots: vaultSlots,
        definition: {
          ...baseDefinition,
          url: route.url,
          headers: undefined,
          oauth: undefined,
        },
        envVars: config.envVars,
        config,
        send: route.send,
        probedCustody: {
          accountId: account?.expectedAccountId?.trim() ?? '',
          credentialGeneration: route.credentialGeneration,
        },
        accountConnectionId: route.connectionId,
        accountConnectionRevision: route.connectionRevision,
      };
    };
    const first = await readRouted();
    if (account?.expectedAccountId !== undefined && first.handler !== 'account')
      throw new McpAccountProbeRefusedError(MCP_ACCOUNT_PROBE_REROUTED_MESSAGE);
    if (first.handler === 'account') return probeThroughAccount(first);
    const paired = await this.repository.readServerRawWithSecrets(
      serverId,
      account?.signal,
    );
    const routed = await routeOf(paired.file.server, paired.vaultSlots);
    account?.signal?.throwIfAborted();
    if (routed.handler === 'account') return probeThroughAccount(routed);
    const baseDefinition = routed.server.definition;
    const baseConfig = selectConfig(routed.server.configs);
    const { definition, configs } = paired.merged();
    const config = selectConfig(configs);
    if (!config) {
      if (configId) {
        throw new McpConfigNotFoundError('config');
      }
      return { baseDefinition, definition, envVars: {} };
    }
    const configured = mergeConfigIntoDefinition(definition, config);
    return {
      baseDefinition,
      ...(baseConfig ? { baseConfig, baseVaultSlots: routed.vaultSlots } : {}),
      definition:
        routed.handler === 'canopy'
          ? await this.attachOAuth(configured, config, {
              ...account?.attach,
              ...(account?.signal ? { signal: account.signal } : {}),
            })
          : configured,
      envVars: config.envVars,
      config,
      ...(routed.handler !== undefined ? { handler: routed.handler } : {}),
    };
  }

  private async computeToolsSourceFingerprint(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    vaultSlots: McpServerVaultSlots,
    oauthRevision:
      | string
      | { readonly observed?: string | undefined } = 'missing',
    signal?: AbortSignal,
  ): Promise<string> {
    const [indexEntry, defaultHandler] = await Promise.all([
      this.repository.readAccountIndexEntry(definition.id),
      this.repository.readDefaultHttpAuthHandler(),
    ]);
    const handler = getMcpHttpAuthDefault(
      definition,
      indexEntry,
      defaultHandler,
    );
    const revision =
      typeof oauthRevision === 'string'
        ? oauthRevision
        : await this.toolsCacheRevision(
            definition.id,
            definition,
            config,
            vaultSlots,
            handler,
            oauthRevision.observed,
          );
    const connection =
      handler === 'account' &&
      this.findAccountConnection &&
      (indexEntry?.accountConnectionId !== undefined ||
        definition.curated?.key !== undefined)
        ? await this.findAccountConnection(
            {
              ...(definition.curated?.key !== undefined
                ? { curatedKey: definition.curated.key }
                : {}),
              ...(indexEntry?.accountConnectionId !== undefined
                ? { accountConnectionId: indexEntry.accountConnectionId }
                : {}),
              configId: config.id,
            },
            signal,
          ).catch((): undefined => undefined)
        : undefined;
    return computeMcpToolsSourceFingerprint({
      definition,
      config,
      oauthRevision: revision,
      handler,
      accountConnectionId: indexEntry?.accountConnectionId,
      connection,
    });
  }

  private async readToolsCache(): Promise<ToolsCacheFile> {
    try {
      const text = await fs.readFile(this.repository.toolsCachePath(), 'utf8');
      return normalizeToolsCache(JSON.parse(text));
    } catch {
      return { version: 1, entries: {} };
    }
  }

  private async writeToolsCacheEntry(
    serverId: string,
    configId: string,
    entry: CatalogMcpServerToolsCacheEntry,
    isCurrent?: () => Promise<boolean>,
  ): Promise<void> {
    const filePath = this.repository.toolsCachePath();
    const runLocked = async (): Promise<void> => {
      if (isCurrent && !(await isCurrent())) return;
      const read = await this.readToolsCache();
      const cache: ToolsCacheFile = {
        version: 1,
        entries: withoutLegacyMcpToolsCacheEntries(read.entries),
      };
      cache.entries[`${serverId}:${configId}`] = {
        tools: [...entry.tools],
        discoveredAt: entry.discoveredAt,
        ...(entry.sourceFingerprint
          ? { sourceFingerprint: entry.sourceFingerprint }
          : {}),
      };
      const tmp = `${filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
      await fs.mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      try {
        // eslint-disable-next-line admitted-writers/no-unadmitted-write -- writes MCP tools cache temp file (repository.toolsCachePath()), never collections; remove when readCollectionMcpRefs moves to collection-store.
        await fs.writeFile(tmp, JSON.stringify(cache, null, 2), {
          encoding: 'utf8',
          mode: 0o600,
        });
        // eslint-disable-next-line admitted-writers/no-unadmitted-write -- commits MCP tools cache file (repository.toolsCachePath()), never collections; remove when readCollectionMcpRefs moves to collection-store.
        await fs.rename(tmp, filePath);
      } catch (error) {
        // eslint-disable-next-line admitted-writers/no-unadmitted-write -- removes failed MCP tools cache temp file, never collections; remove when readCollectionMcpRefs moves to collection-store.
        await fs.unlink(tmp).catch((): void => undefined);
        throw error;
      }
    };
    const mutation = this.toolsCacheQueue.then(() =>
      this.withProcessFileLock
        ? this.withProcessFileLock([filePath], runLocked)
        : runLocked(),
    );
    this.toolsCacheQueue = mutation.catch(() => undefined);
    await mutation;
  }

  async getTools(
    serverId: string,
    configId?: string,
    oauthRevision?: string,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerToolsCacheEntry | null> {
    if (!serverId || !SAFE_MCP_SERVER_ID_RE.test(serverId)) {
      throw new Error(`Invalid MCP server id: ${serverId}`);
    }
    if (configId && !SAFE_MCP_SERVER_ID_RE.test(configId)) {
      throw new Error(`Invalid MCP server config id: ${configId}`);
    }
    const { file, vaultSlots } =
      await this.repository.readServerRawMarked(serverId);
    const config = configId
      ? file.server.configs.find((entry) => entry.id === configId)
      : (file.server.configs.find((entry) => entry.enabled) ??
        file.server.configs[0]);
    if (configId && !config) {
      throw new McpConfigNotFoundError('config');
    }
    if (!config) return null;
    const expectedFingerprint = await this.computeToolsSourceFingerprint(
      file.server.definition,
      config,
      vaultSlots,
      this.oauth ? {} : (oauthRevision ?? 'missing'),
      signal,
    );
    const cache = await this.readToolsCache();
    const entry = cache.entries[`${serverId}:${config.id}`];
    if (!entry || entry.sourceFingerprint !== expectedFingerprint) {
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

  private async checkHttpHealth(
    serverId: string,
    configId: string | undefined,
    def: McpServerDefinitionData,
    startTime: number,
    signal?: AbortSignal,
    send?: McpAccountProbeSend,
  ): Promise<CatalogMcpServerHealthCheckResult> {
    if (!def.url) {
      return {
        serverId,
        ...(configId ? { configId } : {}),
        status: 'unhealthy',
        message: 'No URL configured',
        checkedAt: new Date().toISOString(),
      };
    }
    const deadline = requestDeadline(10_000, signal);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT_HEADER,
        ...(def.headers ?? {}),
      };
      const { response } = await fetchWithSafeRedirects(
        def.url,
        headers,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'canopy-health-check', version: '1.0.0' },
          },
        },
        deadline.signal,
        'initialize',
        undefined,
        send,
      );
      await response.body?.cancel().catch(() => undefined);
      const responseTime = Date.now() - startTime;
      let status: 'healthy' | 'unhealthy' | 'needs_auth';
      let message: string;
      if (response.ok) {
        status = 'healthy';
        message = 'Server is responding';
      } else if (response.status === 401 || response.status === 403) {
        status = 'needs_auth';
        message =
          response.status === 401
            ? 'Authentication required'
            : 'Access forbidden';
      } else {
        status = 'unhealthy';
        message = `HTTP ${String(response.status)}: ${response.statusText}`;
      }
      return {
        serverId,
        ...(configId ? { configId } : {}),
        status,
        statusCode: response.status,
        message,
        responseTime,
        checkedAt: new Date().toISOString(),
      };
    } catch (error: unknown) {
      const responseTime = Date.now() - startTime;
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      let message = errorMessage;
      if (errorMessage.includes('abort') || errorMessage.includes('timeout')) {
        message = 'Connection timed out';
      } else if (errorMessage.includes('ECONNREFUSED')) {
        message = 'Connection refused - server may be down';
      } else if (errorMessage.includes('ENOTFOUND')) {
        message = 'Server not found - check URL';
      }
      return {
        serverId,
        ...(configId ? { configId } : {}),
        status: 'unhealthy',
        message,
        responseTime,
        checkedAt: new Date().toISOString(),
      };
    } finally {
      deadline.clear();
    }
  }

  private async checkCommandHealth(
    serverId: string,
    configId: string | undefined,
    def: McpServerDefinitionData,
    startTime: number,
  ): Promise<CatalogMcpServerHealthCheckResult> {
    if (!def.command) {
      return {
        serverId,
        ...(configId ? { configId } : {}),
        status: 'unhealthy',
        message: 'No command configured',
        checkedAt: new Date().toISOString(),
      };
    }
    if (!isMcpServerCommandSafe(def.command)) {
      return {
        serverId,
        ...(configId ? { configId } : {}),
        status: 'unhealthy',
        message: mcpServerCommandRefusalMessage(def.command),
        checkedAt: new Date().toISOString(),
      };
    }
    if (!areMcpServerArgsSafe(def.args)) {
      return {
        serverId,
        ...(configId ? { configId } : {}),
        status: 'unhealthy',
        message: 'Args contain dangerous flags or shell metacharacters',
        checkedAt: new Date().toISOString(),
      };
    }
    const command = def.command;
    if (this.userEnvironment) {
      let lookup: { readonly found: boolean; readonly hint?: string } | null;
      try {
        lookup = await this.userEnvironment.findCommand(command);
      } catch {
        lookup = null;
      }
      return {
        serverId,
        ...(configId ? { configId } : {}),
        status: lookup?.found ? 'healthy' : 'unhealthy',
        message:
          lookup === null
            ? `Failed to check command '${command}'`
            : lookup.found
              ? `Command '${command}' found`
              : `Command '${command}' not found in PATH${lookup.hint ? `. ${lookup.hint}` : ''}`,
        responseTime: Date.now() - startTime,
        checkedAt: new Date().toISOString(),
      };
    }
    return new Promise<CatalogMcpServerHealthCheckResult>((resolveResult) => {
      const lookupCmd = this.platform === 'win32' ? 'where' : 'which';
      const proc = spawn(lookupCmd, [command], {
        timeout: 5000,
        windowsHide: true,
        shell: false,
      });
      let found = false;
      proc.stdout.on('data', () => {
        found = true;
      });
      proc.on('error', (error: NodeJS.ErrnoException) => {
        const responseTime = Date.now() - startTime;
        const errCode = error.code;
        let message = `Failed to check command '${command}'`;
        if (errCode === 'ENOENT') {
          message = `System utility '${lookupCmd}' not found. Check system PATH configuration.`;
        } else if (errCode === 'EACCES') {
          message = `Permission denied checking command '${command}'`;
        }
        resolveResult({
          serverId,
          ...(configId ? { configId } : {}),
          status: 'unhealthy',
          message,
          responseTime,
          checkedAt: new Date().toISOString(),
        });
      });
      proc.on('close', (code) => {
        const responseTime = Date.now() - startTime;
        resolveResult({
          serverId,
          ...(configId ? { configId } : {}),
          status: code === 0 || found ? 'healthy' : 'unhealthy',
          message:
            code === 0 || found
              ? `Command '${command}' found`
              : `Command '${command}' not found in PATH`,
          responseTime,
          checkedAt: new Date().toISOString(),
        });
      });
    });
  }

  async checkHealth(
    serverId: string,
    configId?: string,
    signal?: AbortSignal,
    expectedAccountId?: string,
  ): Promise<CatalogMcpServerHealthCheckResult> {
    if (!serverId || !SAFE_MCP_SERVER_ID_RE.test(serverId)) {
      throw new Error(`Invalid MCP server id: ${serverId}`);
    }
    if (configId && !SAFE_MCP_SERVER_ID_RE.test(configId)) {
      throw new Error(`Invalid MCP server config id: ${configId}`);
    }
    const startTime = Date.now();
    const probeStartedAt = new Date(startTime).toISOString();
    const healthGeneration = this.getHealthGeneration(serverId);
    let observedRevision: string | undefined;
    const {
      definition: def,
      config,
      send,
      probedCustody,
    } = await this.resolveDefinitionForTest(serverId, configId, {
      ...(expectedAccountId !== undefined ? { expectedAccountId } : {}),
      ...(signal ? { signal } : {}),
      attach: {
        observe: (revision) => {
          observedRevision = revision;
        },
      },
    });
    const result =
      def.type === 'http'
        ? await this.checkHttpHealth(
            serverId,
            config?.id ?? configId,
            def,
            startTime,
            signal,
            send,
          )
        : await this.checkCommandHealth(serverId, configId, def, startTime);
    const resultWithStart: CatalogMcpServerHealthCheckResult = {
      ...result,
      probeStartedAt,
    };
    if (
      !(await this.attachedCredentialCurrent(
        serverId,
        config?.id ?? configId,
        observedRevision,
      ))
    )
      return resultWithStart;
    const stale = await this.recordProbeHealth(
      resultWithStart,
      healthGeneration,
      probedCustody,
      signal,
    );
    return { ...resultWithStart, ...stale };
  }

  private async discoverHttpTools(
    definition: McpServerDefinitionData,
    signal?: AbortSignal,
    send?: McpAccountProbeSend,
  ): Promise<string[]> {
    if (!definition.url) {
      throw new McpProbeDiscoveryError(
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

    const requestJsonRpc = async (
      reqHeaders: Record<string, string>,
      body: Record<string, unknown>,
      timeoutMs: number,
      phase: 'initialize' | 'tools',
      safeTarget?: SafeHttpTarget,
      onSession?: (target: SafeHttpTarget, endpoint: URL, id: string) => void,
    ): Promise<{
      ok: boolean;
      status: number;
      statusText: string;
      message: Record<string, unknown> | null;
      responseBytes: number;
      safeTarget: SafeHttpTarget;
    }> => {
      const deadline = requestDeadline(timeoutMs, signal);
      try {
        let response: Response;
        let endpoint: URL;
        let target: SafeHttpTarget;
        try {
          ({ response, endpoint, target } = await fetchWithSafeRedirects(
            url,
            reqHeaders,
            body,
            deadline.signal,
            phase,
            safeTarget,
            send,
          ));
        } catch (error) {
          if (error instanceof McpProbeDiscoveryError) throw error;
          const message =
            error instanceof Error ? error.message : 'Unknown error';
          throw new McpProbeDiscoveryError(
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
          const expectedId =
            typeof body.id === 'number' || typeof body.id === 'string'
              ? body.id
              : undefined;
          const rpcMessage = await readMcpJsonRpcResponse(
            response,
            phase,
            expectedId,
          );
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
    };

    try {
      const init = await requestJsonRpc(
        headers,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'canopy-health-check', version: '1.0.0' },
          },
        },
        30_000,
        'initialize',
        undefined,
        (target, endpoint, id) => {
          negotiatedHeaders.set('mcp-session-id', id);
          closeSession = async (): Promise<void> => {
            const closeDeadline = requestDeadline(MCP_SESSION_CLOSE_TIMEOUT_MS);
            try {
              const cleanupHeaders = new Headers(negotiatedHeaders);
              cleanupHeaders.delete('content-length');
              cleanupHeaders.delete('transfer-encoding');
              const resp = send
                ? await send(endpoint, {
                    method: 'DELETE',
                    headers: Object.fromEntries(cleanupHeaders),
                    signal: closeDeadline.signal,
                  })
                : await requestPinnedHttpResponse(
                    endpoint,
                    target.addresses,
                    'DELETE',
                    Object.fromEntries(cleanupHeaders),
                    undefined,
                    closeDeadline.signal,
                  );
              await resp.body?.cancel().catch(() => undefined);
            } catch {
            } finally {
              closeDeadline.clear();
            }
          };
        },
      );
      const safeTarget = init.safeTarget;
      if (!init.ok) {
        throw new McpProbeDiscoveryError(
          `HTTP ${String(init.status)}: ${init.statusText}`,
          init.status === 401 || init.status === 403 ? 'auth' : 'http',
          'initialize',
          init.status,
        );
      }
      const initData = init.message ?? {};
      if (initData.error) {
        const rpcError = initData.error;
        throw new McpProbeDiscoveryError(
          isRecord(rpcError) && typeof rpcError.message === 'string'
            ? rpcError.message
            : JSON.stringify(rpcError),
          'rpc',
          'initialize',
        );
      }
      if (!isRecord(initData.result)) {
        throw new McpProbeDiscoveryError(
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
        throw new McpProbeDiscoveryError(
          'MCP server returned an unsupported protocol version',
          'invalid',
          'initialize',
        );
      }
      negotiatedHeaders.set('MCP-Protocol-Version', negotiatedProtocolVersion);
      const sessionHeaders = Object.fromEntries(negotiatedHeaders);
      const notifyDeadline = requestDeadline(10_000, signal);
      try {
        const { response } = await fetchWithSafeRedirects(
          url,
          sessionHeaders,
          {
            jsonrpc: '2.0',
            method: 'notifications/initialized',
            params: {},
          },
          notifyDeadline.signal,
          'tools',
          safeTarget,
          send,
        );
        await response.body?.cancel().catch(() => undefined);
        if (!response.ok) {
          throw new McpProbeDiscoveryError(
            `HTTP ${String(response.status)}: ${response.statusText}`,
            'tools-http',
            'tools',
            response.status,
          );
        }
      } catch (error) {
        if (error instanceof McpProbeDiscoveryError) throw error;
        const message =
          error instanceof Error ? error.message : 'Unknown error';
        throw new McpProbeDiscoveryError(
          message,
          isAbortLikeError(error) ? 'timeout' : 'network',
          'tools',
        );
      } finally {
        notifyDeadline.clear();
      }
      return await listMcpToolNames(async (request, timeoutMs) => {
        const toolsResult = await requestJsonRpc(
          sessionHeaders,
          request,
          timeoutMs,
          'tools',
          safeTarget,
        );
        if (!toolsResult.ok) {
          throw new McpProbeDiscoveryError(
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

  async discoverAccountTools(
    connectionId: string,
    expectedAccountId: string,
    signal?: AbortSignal,
  ): Promise<{ tools: string[]; discoveredAt: string }> {
    if (!this.accountMcpProbe)
      throw new McpAccountProbeRefusedError(
        MCP_ACCOUNT_PROBE_UNAVAILABLE_MESSAGE,
      );
    const route = await this.accountMcpProbe.resolve(
      { accountConnectionId: connectionId },
      { expectedAccountId, ...(signal ? { signal } : {}) },
    );
    if (route.kind === 'refused')
      throw new McpAccountProbeRefusedError(
        route.message,
        route.signInRequired === true,
      );
    const probedCustody: McpAccountProbeCustody = {
      accountId: expectedAccountId.trim(),
      credentialGeneration: route.credentialGeneration,
    };
    const refuseIfCustodyMoved = async (): Promise<void> => {
      if (!(await this.accountCustodyStillHeld(probedCustody)))
        throw new McpAccountProbeRefusedError(
          MCP_ACCOUNT_PROBE_SIGN_IN_MESSAGE,
          true,
        );
    };
    const now = new Date().toISOString();
    let tools: string[];
    try {
      tools = await this.discoverHttpTools(
        {
          id: connectionId,
          name: connectionId,
          description: '',
          type: 'http',
          httpAuthHandler: 'account',
          url: route.url,
          createdAt: now,
          updatedAt: now,
        },
        signal,
        route.send,
      );
    } catch (error) {
      if (!signal?.aborted) await refuseIfCustodyMoved();
      throw error;
    }
    await refuseIfCustodyMoved();
    return { tools, discoveredAt: new Date().toISOString() };
  }

  private async testHttpConnection(
    serverId: string,
    configId: string | undefined,
    def: McpServerDefinitionData,
    startTime: number,
    signal?: AbortSignal,
    send?: McpAccountProbeSend,
  ): Promise<CatalogMcpServerTestConnectionResult> {
    if (!def.url) {
      return {
        serverId,
        ...(configId ? { configId } : {}),
        success: false,
        message: 'No URL configured',
      };
    }
    try {
      const tools = await this.discoverHttpTools(def, signal, send);
      const responseTime = Date.now() - startTime;
      return {
        serverId,
        ...(configId ? { configId } : {}),
        success: true,
        message:
          tools.length > 0
            ? `Connected successfully, ${String(tools.length)} tools available`
            : 'Connected successfully',
        tools,
        responseTime,
      };
    } catch (error: unknown) {
      const responseTime = Date.now() - startTime;
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      if (error instanceof McpProbeDiscoveryError) {
        const endpointReachable = error.phase === 'tools';
        if (error.kind === 'auth') {
          return {
            serverId,
            ...(configId ? { configId } : {}),
            success: false,
            message: 'Authentication failed',
            error: error.message,
            endpointReachable,
            responseTime,
          };
        }
        if (error.kind === 'http') {
          return {
            serverId,
            ...(configId ? { configId } : {}),
            success: false,
            message: 'Server returned error',
            error: error.message,
            endpointReachable,
            responseTime,
          };
        }
        if (error.kind === 'rpc') {
          return {
            serverId,
            ...(configId ? { configId } : {}),
            success: false,
            message: 'MCP error',
            error: error.message,
            endpointReachable,
            responseTime,
          };
        }
        if (error.kind === 'tools-http') {
          return {
            serverId,
            ...(configId ? { configId } : {}),
            success: false,
            message: 'MCP tools/list failed',
            error: error.message,
            endpointReachable,
            responseTime,
          };
        }
        if (error.kind === 'invalid') {
          return {
            serverId,
            ...(configId ? { configId } : {}),
            success: false,
            message: error.message,
            endpointReachable,
            responseTime,
          };
        }
      }
      let message = 'Connection failed';
      if (
        (error instanceof McpProbeDiscoveryError && error.kind === 'timeout') ||
        errorMessage.includes('abort') ||
        errorMessage.includes('timeout')
      ) {
        message = 'Connection timed out';
      } else if (errorMessage.includes('ECONNREFUSED')) {
        message = 'Connection refused - server may be down';
      } else if (errorMessage.includes('ENOTFOUND')) {
        message = 'Server not found - check URL';
      }
      return {
        serverId,
        ...(configId ? { configId } : {}),
        success: false,
        message,
        error: errorMessage,
        ...(error instanceof McpProbeDiscoveryError
          ? { endpointReachable: error.phase === 'tools' }
          : {}),
        responseTime,
      };
    }
  }

  private async testCommandConnection(
    serverId: string,
    configId: string | undefined,
    def: McpServerDefinitionData,
    startTime: number,
    envVars: Record<string, string>,
  ): Promise<CatalogMcpServerTestConnectionResult> {
    if (!def.command) {
      return {
        serverId,
        ...(configId ? { configId } : {}),
        success: false,
        message: 'No command configured',
      };
    }
    if (!isMcpServerCommandSafe(def.command)) {
      return {
        serverId,
        ...(configId ? { configId } : {}),
        success: false,
        message: mcpServerCommandRefusalMessage(def.command),
      };
    }
    if (!areMcpServerArgsSafe(def.args)) {
      return {
        serverId,
        ...(configId ? { configId } : {}),
        success: false,
        message: 'Args contain dangerous flags or shell metacharacters',
      };
    }
    const command = def.command;
    const args = def.args ?? [];
    const serverEnv = sanitizeMcpServerEnvVars(envVars);
    let env: NodeJS.ProcessEnv;
    if (this.userEnvironment) {
      try {
        env = await this.userEnvironment.serverEnvironment(serverEnv);
      } catch {
        return {
          serverId,
          ...(configId ? { configId } : {}),
          success: false,
          message: 'Failed to prepare the server environment',
        };
      }
    } else {
      env = { ...process.env, ...serverEnv };
    }
    return new Promise<CatalogMcpServerTestConnectionResult>(
      (resolveResult) => {
        const proc = spawn(command, args, {
          timeout: 15_000,
          env,
          windowsHide: true,
          shell: false,
        });
        let stdoutBuffer: Buffer = Buffer.alloc(0);
        let stderr = '';
        let resolved = false;
        let initialized = false;
        const afterInitialize = (): { endpointReachable?: true } =>
          initialized ? { endpointReachable: true } : {};

        const timeoutId = setTimeout(() => {
          if (!resolved) {
            resolved = true;
            proc.kill();
            resolveResult({
              serverId,
              ...(configId ? { configId } : {}),
              success: false,
              message: initialized
                ? 'MCP tools/list failed'
                : 'Connection timed out',
              ...(initialized ? { error: 'tools/list timed out' } : {}),
              ...afterInitialize(),
              responseTime: Date.now() - startTime,
            });
          }
        }, 15_000);

        const pending = new Map<
          number,
          { answer: (page: McpToolsPage) => void; fail: (error: Error) => void }
        >();
        const failPending = (error: Error): void => {
          for (const { fail } of pending.values()) fail(error);
          pending.clear();
        };
        const send = (message: Record<string, unknown>): void => {
          proc.stdin.write(encodeMcpMessage(message));
        };
        const request = (
          message: { id: number } & Record<string, unknown>,
        ): Promise<McpToolsPage> =>
          new Promise<McpToolsPage>((answer, fail) => {
            pending.set(message.id, { answer, fail });
            send(message);
          });

        const finish = (result: CatalogMcpServerTestConnectionResult): void => {
          if (resolved) return;
          resolved = true;
          clearTimeout(timeoutId);
          proc.kill();
          resolveResult(result);
        };

        const failConnection = (error: Error, message: string): void => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeoutId);
            resolveResult({
              serverId,
              ...(configId ? { configId } : {}),
              success: false,
              message,
              error: error.message,
              ...afterInitialize(),
              responseTime: Date.now() - startTime,
            });
            proc.kill();
          }
          failPending(error);
        };

        proc.stdout.on('data', (data: Buffer) => {
          stdoutBuffer = Buffer.concat([stdoutBuffer, data]);
          const parsed = parseMcpMessages(stdoutBuffer);
          stdoutBuffer = parsed.remaining;
          if (stdoutBuffer.length > MCP_DISCOVERY_MAX_RESPONSE_BYTES) {
            failConnection(
              new Error(
                `MCP server output exceeds ${String(MCP_DISCOVERY_MAX_RESPONSE_BYTES)} bytes without a newline`,
              ),
              'MCP server sent an invalid response',
            );
            return;
          }
          for (const { message, bytes } of parsed.messages) {
            const id = message['id'];
            if (typeof message['method'] === 'string') {
              if (typeof id === 'number' || typeof id === 'string') {
                send(
                  message['method'] === 'ping'
                    ? { jsonrpc: '2.0', id, result: {} }
                    : {
                        jsonrpc: '2.0',
                        id,
                        error: { code: -32601, message: 'Method not found' },
                      },
                );
              }
              continue;
            }
            if (!('result' in message) && !('error' in message)) continue;
            const entry = typeof id === 'number' ? pending.get(id) : undefined;
            if (!entry || typeof id !== 'number') continue;
            pending.delete(id);
            entry.answer({ message, responseBytes: bytes });
          }
        });

        proc.stderr.on('data', (data: Buffer) => {
          stderr += data.toString('utf8');
        });

        proc.on('error', (error: Error) =>
          failConnection(error, 'Failed to start server'),
        );
        proc.stdin.on('error', (error: Error) =>
          failConnection(error, 'MCP server input pipe failed'),
        );
        proc.on('close', (code) => {
          failPending(new Error(`Server exited with code ${String(code)}`));
          if (!resolved) {
            resolved = true;
            clearTimeout(timeoutId);
            resolveResult({
              serverId,
              ...(configId ? { configId } : {}),
              success: false,
              message: initialized
                ? 'MCP tools/list failed'
                : code === 0
                  ? 'Server exited before completing MCP initialization'
                  : `Server exited with code ${String(code)}`,
              ...(stderr ? { error: stderr } : {}),
              ...afterInitialize(),
              responseTime: Date.now() - startTime,
            });
          }
        });

        const exchange = async (): Promise<void> => {
          const init = (
            await request({
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: {
                protocolVersion: '2024-11-05',
                capabilities: {},
                clientInfo: { name: 'canopy-health-check', version: '1.0.0' },
              },
            })
          ).message;
          const initResult = init?.['result'];
          if (!isRecord(initResult)) {
            const rpcError = init?.['error'];
            finish({
              serverId,
              ...(configId ? { configId } : {}),
              success: false,
              message: 'MCP error',
              error:
                isRecord(rpcError) && typeof rpcError['message'] === 'string'
                  ? rpcError['message']
                  : 'The server did not complete MCP initialization',
              responseTime: Date.now() - startTime,
            });
            return;
          }
          initialized = true;
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          const capabilities = initResult['capabilities'];
          let tools: string[] = [];
          if (isRecord(capabilities) && capabilities['tools'] !== undefined) {
            try {
              tools = await listMcpToolNames(
                (page) => request(page),
                MCP_DISCOVERY_MAX_RESPONSE_BYTES,
              );
            } catch (error) {
              finish({
                serverId,
                ...(configId ? { configId } : {}),
                success: false,
                message: 'MCP tools/list failed',
                error: error instanceof Error ? error.message : String(error),
                endpointReachable: true,
                responseTime: Date.now() - startTime,
              });
              return;
            }
          }
          finish({
            serverId,
            ...(configId ? { configId } : {}),
            success: true,
            message:
              tools.length > 0
                ? `Connected successfully, ${String(tools.length)} tools available`
                : 'Connected successfully',
            tools,
            responseTime: Date.now() - startTime,
          });
        };

        exchange().catch((error: unknown) => {
          failConnection(
            error instanceof Error ? error : new Error(String(error)),
            'MCP server input pipe failed',
          );
        });
      },
    );
  }

  async testConnection(
    serverId: string,
    configId?: string,
    signal?: AbortSignal,
    expectedAccountId?: string,
  ): Promise<CatalogMcpServerTestConnectionResult> {
    if (!serverId || !SAFE_MCP_SERVER_ID_RE.test(serverId)) {
      throw new Error(`Invalid MCP server id: ${serverId}`);
    }
    if (configId && !SAFE_MCP_SERVER_ID_RE.test(configId)) {
      throw new Error(`Invalid MCP server config id: ${configId}`);
    }
    const startTime = Date.now();
    const probeStartedAt = new Date(startTime).toISOString();
    const healthGeneration = this.getHealthGeneration(serverId);
    let observedRevision: string | undefined;
    const {
      definition: def,
      baseDefinition,
      baseConfig,
      baseVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
      config,
      envVars,
      send,
      probedCustody,
      accountConnectionId,
      accountConnectionRevision,
    } = await this.resolveDefinitionForTest(serverId, configId, {
      ...(expectedAccountId !== undefined ? { expectedAccountId } : {}),
      ...(signal ? { signal } : {}),
      attach: {
        observe: (revision) => {
          observedRevision = revision;
        },
      },
    });
    const result =
      def.type === 'http'
        ? await this.testHttpConnection(
            serverId,
            config?.id ?? configId,
            def,
            startTime,
            signal,
            send,
          )
        : await this.testCommandConnection(
            serverId,
            configId,
            def,
            startTime,
            envVars,
          );
    const credentialCurrent = (): Promise<boolean> =>
      this.attachedCredentialCurrent(
        serverId,
        config?.id ?? configId,
        observedRevision,
      );
    const published = await credentialCurrent();
    const stale = published
      ? await this.recordProbeHealth(
          healthFromConnectionTest(result, probeStartedAt),
          healthGeneration,
          probedCustody,
          signal,
        )
      : {};
    if (
      published &&
      result.success &&
      baseConfig &&
      result.tools &&
      probedCustody === undefined
    ) {
      try {
        await this.writeToolsCacheEntry(
          serverId,
          baseConfig.id,
          {
            tools: result.tools,
            discoveredAt: new Date().toISOString(),
            sourceFingerprint: await this.computeToolsSourceFingerprint(
              baseDefinition,
              baseConfig,
              baseVaultSlots,
              { observed: observedRevision },
              signal,
            ),
          },
          credentialCurrent,
        );
      } catch {}
    }
    return {
      ...result,
      ...(accountConnectionId !== undefined ? { accountConnectionId } : {}),
      ...(accountConnectionRevision !== undefined
        ? { accountConnectionRevision }
        : {}),
      ...stale,
    };
  }

  private async buildStatusForDeviceServer(
    entry: McpServerIndexEntry,
    server: McpServerData,
    vaultSlots: McpServerVaultSlots,
    globalHandler: McpHttpAuthHandler,
    bound:
      | {
          readonly expectedAccountId: string;
          readonly account: McpAccountStatusRead;
        }
      | undefined,
  ): Promise<CatalogMcpServerStatusListEntry> {
    const expectedAccountId = bound?.expectedAccountId;
    const reachabilityOf = (
      health: CatalogMcpServerHealthCheckResult | undefined,
    ): 'reachable' | 'unreachable' | 'unknown' =>
      !health
        ? 'unknown'
        : health.status === 'unhealthy'
          ? 'unreachable'
          : 'reachable';

    if (server.definition.type === 'command') {
      const health = await this.visibleHealth(entry.id, expectedAccountId);
      const reachability = reachabilityOf(health);
      return {
        serverId: entry.id,
        transport: 'command',
        connectionStatus:
          reachability === 'reachable'
            ? 'connected'
            : reachability === 'unreachable'
              ? 'unreachable'
              : 'unknown',
        reachability,
        configs: server.configs.map((config) => ({
          configId: config.id,
          authStatus: 'unsupported',
        })),
        ...(health
          ? {
              lastCheckedAt: health.checkedAt,
              ...(typeof health['probeStartedAt'] === 'string'
                ? { probeStartedAt: health['probeStartedAt'] }
                : {}),
            }
          : {}),
      };
    }

    const handler = getMcpHttpAuthDefault(
      server.definition,
      entry,
      globalHandler,
    );
    const handlerSource = server.definition.httpAuthHandler
      ? 'server'
      : 'default';
    const signIn = await this.signInStatuses(server, vaultSlots, handler);
    const configs: CatalogMcpServerStatusListEntry['configs'] =
      await Promise.all(
        server.configs.map(async (config) => {
          if (!config.enabled || handler === 'provider') {
            return { configId: config.id, authStatus: 'not_configured' };
          }
          if (handler === 'account') {
            return {
              configId: config.id,
              authStatus:
                (await bound?.account.authStatus({
                  serverId: entry.id,
                  configId: config.id,
                  ...(server.definition.curated?.key !== undefined
                    ? { curatedKey: server.definition.curated.key }
                    : {}),
                  ...(entry.accountConnectionId !== undefined
                    ? { accountConnectionId: entry.accountConnectionId }
                    : {}),
                })) ?? 'not_connected',
            };
          }
          if (mcpServerConfigHasAuthToken(config, vaultSlots)) {
            return { configId: config.id, authStatus: 'connected' };
          }
          const stored = signIn?.get(config.id);
          if (stored) return { configId: config.id, ...stored };
          return {
            configId: config.id,
            authStatus: server.definition.oauth
              ? 'not_connected'
              : 'not_configured',
          };
        }),
      );
    const health = await this.visibleHealth(entry.id, expectedAccountId);
    const reachability = reachabilityOf(health);
    const enabledIds = new Set(
      server.configs.filter((c) => c.enabled).map((c) => c.id),
    );
    const enabledAuth = configs.filter((c) => enabledIds.has(c.configId));

    const refreshable = (c: (typeof enabledAuth)[number]): boolean =>
      c.authStatus === 'expired' && c.canRefresh === true;
    let connectionStatus: CatalogMcpServerStatusListEntry['connectionStatus'];
    if (handler === 'account') {
      connectionStatus =
        enabledAuth.length === 0 ||
        enabledAuth.some((c) => c.authStatus === 'unknown')
          ? 'unknown'
          : enabledAuth.every((c) => c.authStatus === 'connected')
            ? 'connected'
            : 'auth_required';
    } else if (reachability === 'unreachable') {
      connectionStatus = 'unreachable';
    } else if (reachability === 'unknown') {
      connectionStatus = 'unknown';
    } else if (
      handler !== 'provider' &&
      health?.status === 'needs_auth' &&
      !enabledAuth.some(refreshable)
    ) {
      connectionStatus = 'auth_required';
    } else if (handler === 'provider') {
      connectionStatus = 'connected';
    } else if (enabledAuth.length === 0) {
      connectionStatus = 'unknown';
    } else if (
      enabledAuth.some(
        (c) =>
          c.authStatus === 'unknown' || c['secureStorageFailure'] !== undefined,
      )
    ) {
      connectionStatus = 'unknown';
    } else if (
      enabledAuth.some(refreshable) &&
      enabledAuth.every((c) => c.authStatus === 'connected' || refreshable(c))
    ) {
      connectionStatus = 'unknown';
    } else if (
      enabledAuth.every((c) => c.authStatus === 'connected') ||
      (!server.definition.oauth &&
        health?.status === 'healthy' &&
        enabledAuth.every(
          (c) =>
            c.authStatus === 'not_configured' || c.authStatus === 'connected',
        ))
    ) {
      connectionStatus = 'connected';
    } else {
      connectionStatus = 'auth_required';
    }

    return {
      serverId: entry.id,
      transport: 'http',
      connectionStatus,
      reachability,
      handler,
      handlerSource,
      configs,
      ...(health
        ? {
            lastCheckedAt: health.checkedAt,
            ...(typeof health['probeStartedAt'] === 'string'
              ? { probeStartedAt: health['probeStartedAt'] }
              : {}),
          }
        : {}),
    };
  }

  private async signInStatuses(
    server: McpServerData,
    vaultSlots: McpServerVaultSlots,
    handler: McpHttpAuthHandler,
  ): Promise<ReadonlyMap<string, StoredSignInStatus> | null> {
    if (!this.oauth || handler !== 'canopy') return null;
    const configs = server.configs.filter(
      (config) =>
        config.enabled && !mcpServerConfigHasAuthToken(config, vaultSlots),
    );
    if (configs.length === 0) return null;
    const binding = mcpOAuthStatusBindingForDefinition(server.definition);
    let facts: readonly McpOAuthStatusFacts[] | null;
    try {
      facts = await this.oauth.statusFor(
        configs.map((config) => ({
          serverId: server.definition.id,
          configId: config.id,
          binding,
        })),
      );
    } catch {
      facts = null;
    }
    const statuses = new Map<string, StoredSignInStatus>();
    configs.forEach((config, index) => {
      const fact = facts?.[index];
      if (!fact) {
        if (server.definition.oauth)
          statuses.set(config.id, { authStatus: 'unknown' });
        return;
      }
      if (!server.definition.oauth && !fact.hasStoredToken) return;
      const status = mcpOAuthAuthStatusForDefinition(fact);
      statuses.set(config.id, {
        authStatus: status.status,
        ...(status.canRefresh !== undefined
          ? { canRefresh: status.canRefresh }
          : {}),
        ...(status.expiresAt !== undefined
          ? { expiresAt: status.expiresAt }
          : {}),
        ...(status.authErrorRevision !== undefined
          ? { authErrorRevision: status.authErrorRevision }
          : {}),
        ...(status.lastError !== undefined
          ? { lastError: truncateMcpOAuthText(status.lastError) }
          : {}),
        ...(status.secureStorageFailure !== undefined
          ? {
              secureStorageFailure: {
                version: status.secureStorageFailure.version,
                code: status.secureStorageFailure.code,
                operation: status.secureStorageFailure.operation,
                state: status.secureStorageFailure.state,
                backend: status.secureStorageFailure.backend,
                retryable: status.secureStorageFailure.retryable,
              },
            }
          : {}),
      });
    });
    return statuses;
  }

  async verifyConnection(
    serverId: string,
    configId: string,
    signal: AbortSignal,
    isCurrent?: () => Promise<boolean>,
  ): Promise<McpOAuthDeviceVerifyOutcome> {
    const oauth = this.oauth;
    if (
      !oauth ||
      !SAFE_MCP_SERVER_ID_RE.test(serverId) ||
      !SAFE_MCP_SERVER_ID_RE.test(configId)
    )
      return { status: 'failed' };
    const healthGeneration = this.getHealthGeneration(serverId);
    const storedFile = async (): Promise<string | null> => {
      const { server } = await this.repository.readServerRaw(serverId);
      const selected = server.configs.find((entry) => entry.id === configId);
      if (
        selected?.enabled !== true ||
        getMcpHttpAuthDefault(
          server.definition,
          await this.repository.readAccountRoutingEntry(serverId),
          await this.repository.readDefaultHttpAuthHandler(),
        ) !== 'canopy'
      )
        return null;
      return JSON.stringify([server.definition, selected]);
    };
    let reachable = true;
    const stillCurrent = async (
      probedFile: string,
      credential: string,
    ): Promise<boolean> => {
      try {
        return (
          !signal.aborted &&
          healthGeneration === this.getHealthGeneration(serverId) &&
          (await storedFile()) === probedFile &&
          (reachable
            ? await oauth.revisionOf(serverId, configId)
            : 'missing') === credential &&
          (isCurrent ? await isCurrent() : true) &&
          !signal.aborted &&
          healthGeneration === this.getHealthGeneration(serverId)
        );
      } catch {
        return false;
      }
    };
    const initial = await this.repository
      .readServerRawMarked(serverId)
      .then(async ({ file: { server }, vaultSlots }) => {
        const selected = server.configs.find((entry) => entry.id === configId);
        return {
          handler: getMcpHttpAuthDefault(
            server.definition,
            await this.repository.readAccountRoutingEntry(serverId),
            await this.repository.readDefaultHttpAuthHandler(),
          ),
          definition: server.definition,
          config: selected,
          vaultSlots,
          file: JSON.stringify([server.definition, selected]),
        };
      })
      .catch((): null => null);
    if (initial?.handler !== 'canopy') return { status: 'failed' };
    reachable =
      initial.config !== undefined &&
      oauth.attachReadsStore(
        initial.definition,
        withTokenPresence(initial.config, initial.vaultSlots),
      );
    const before = initial.config
      ? await this.toolsCacheRevision(
          serverId,
          initial.definition,
          initial.config,
          initial.vaultSlots,
          initial.handler,
        )
      : 'missing';
    let observedRevision: string | undefined;
    let rejectedOAuthTokenRevision: string | undefined;
    let expiresAtMs: number | undefined;
    let resolved: ResolvedProbeDefinition;
    try {
      resolved = await this.resolveDefinitionForTest(serverId, configId, {
        signal,
        attach: {
          observe: (revision, hasBearer, expiresAt) => {
            observedRevision = revision;
            rejectedOAuthTokenRevision = hasBearer ? revision : undefined;
            if (hasBearer && expiresAt !== undefined) {
              const expiration = Date.parse(expiresAt);
              if (Number.isFinite(expiration)) expiresAtMs = expiration;
            }
          },
          preserveMismatchedBinding: true,
          keepRefreshUnavailable: true,
        },
      });
    } catch (error) {
      if (
        error instanceof McpOAuthAttachUnavailableError ||
        error instanceof McpServerSecretsUnavailableError
      )
        throw error;
      if (
        error instanceof McpOAuthRefreshUnavailable &&
        (await stillCurrent(initial.file, error.revision))
      )
        return {
          status: 'needs_auth',
          rejectedOAuthTokenRevision: error.revision,
        };
      return { status: 'failed' };
    }
    const {
      definition,
      baseDefinition,
      baseConfig,
      baseVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
    } = resolved;
    if (
      resolved.handler !== 'canopy' ||
      resolved.send !== undefined ||
      definition.type !== 'http' ||
      !baseConfig
    )
      return { status: 'failed' };
    let result: McpOAuthDeviceVerifyOutcome;
    try {
      result = {
        status: 'ready',
        tools: await this.discoverHttpTools(definition, signal),
        usedAuthorization: Object.entries(definition.headers ?? {}).some(
          ([name, value]) =>
            /^(?:authorization|(?:x-)?api-key)$/i.test(name) &&
            value.trim() !== '',
        ),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      };
    } catch (error) {
      result =
        error instanceof McpProbeDiscoveryError &&
        (error.statusCode === 401 || error.statusCode === 403)
          ? {
              status: 'needs_auth',
              ...(rejectedOAuthTokenRevision !== undefined
                ? { rejectedOAuthTokenRevision }
                : {}),
            }
          : { status: 'failed' };
    }
    const canPublish = (): boolean =>
      !signal.aborted &&
      healthGeneration === this.getHealthGeneration(serverId) &&
      (result.status !== 'ready' ||
        expiresAtMs === undefined ||
        Date.now() < expiresAtMs);
    const credential = observedRevision ?? before;
    const probedFile = JSON.stringify([baseDefinition, baseConfig]);
    const current = async (): Promise<boolean> =>
      (await stillCurrent(probedFile, credential)) && canPublish();
    if (!(await current())) return { status: 'failed' };
    const checkedAt = new Date().toISOString();
    if (result.status === 'ready') {
      try {
        await this.writeToolsCacheEntry(
          serverId,
          baseConfig.id,
          {
            tools: [...result.tools],
            discoveredAt: checkedAt,
            sourceFingerprint: await this.computeToolsSourceFingerprint(
              baseDefinition,
              baseConfig,
              baseVaultSlots,
              { observed: credential },
              signal,
            ),
          },
          current,
        );
      } catch {}
      if (!(await current())) return { status: 'failed' };
    }
    if (!canPublish()) return { status: 'failed' };
    this.recordHealth(
      {
        serverId,
        configId,
        checkedAt,
        message:
          result.status === 'ready'
            ? 'Server is responding'
            : result.status === 'needs_auth'
              ? 'Sign-in is required'
              : 'Tool discovery failed',
        status:
          result.status === 'ready'
            ? 'healthy'
            : result.status === 'needs_auth'
              ? 'needs_auth'
              : 'unhealthy',
      },
      healthGeneration,
    );
    return result.status === 'failed' ? result : { ...result, checkedAt };
  }

  listStatuses(): Promise<CatalogMcpServerStatusListEntry[]> {
    return this.buildStatuses();
  }

  async listStatusesForAccount(options: {
    readonly expectedAccountId: string;
    readonly freshAccounts?: boolean;
    readonly reauth?: McpAccountReauthReport;
    readonly signal?: AbortSignal;
  }): Promise<CatalogMcpServerStatusListEntry[] | 'account_changed'> {
    const { expectedAccountId, freshAccounts, reauth, signal } = options;
    const account = await this.accountMcpProbe?.readStatus({
      expectedAccountId,
      ...(freshAccounts ? { fresh: true } : {}),
      ...(reauth ? { reauth } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!account) return this.buildStatuses();
    if (account === 'account_changed') return account;
    const statuses = await this.buildStatuses({ expectedAccountId, account });
    return (await account.isCurrent()) ? statuses : 'account_changed';
  }

  private async buildStatuses(bound?: {
    readonly expectedAccountId: string;
    readonly account: McpAccountStatusRead;
  }): Promise<CatalogMcpServerStatusListEntry[]> {
    const expectedAccountId = bound?.expectedAccountId;
    const [index, defaultHandler] = await Promise.all([
      this.repository.readIndexRaw(),
      this.repository.readDefaultHttpAuthHandler(),
    ]);
    const statuses: CatalogMcpServerStatusListEntry[] = [];
    const rows = bound?.account.connections.length
      ? flattenMcpServerRows(
          mergeAccountMcpInventory(index.servers, [
            ...bound.account.connections,
          ]),
        )
      : index.servers;
    for (const entry of rows) {
      if (bound && entry.accountConnection) {
        const { id, configId } = entry.accountConnection;
        const authStatus = await bound.account.authStatus({
          serverId: entry.id,
          configId,
          accountConnectionId: id,
        });
        statuses.push({
          serverId: entry.id,
          transport: 'http',
          handler: 'account',
          handlerSource: 'server',
          connectionStatus:
            authStatus === 'connected' ? 'connected' : 'auth_required',
          reachability: 'unknown',
          configs: [{ configId, authStatus }],
        });
        continue;
      }
      let server: McpServerData | null = null;
      let vaultSlots: McpServerVaultSlots | undefined;
      try {
        const read = await this.repository.readServerRawMarked(entry.id);
        server = read.file.server;
        vaultSlots = read.vaultSlots;
      } catch {
        server = null;
      }
      if (!server || vaultSlots === undefined) {
        const health = await this.visibleHealth(entry.id, expectedAccountId);
        statuses.push({
          serverId: entry.id,
          transport: entry.type,
          connectionStatus:
            health?.status === 'unhealthy' ? 'unreachable' : 'unknown',
          reachability: !health
            ? 'unknown'
            : health.status === 'unhealthy'
              ? 'unreachable'
              : 'reachable',
          configs: entry.configs.map((config) => ({
            configId: config.id,
            authStatus:
              entry.type === 'command' ? 'unsupported' : 'not_configured',
          })),
          ...(health
            ? {
                lastCheckedAt: health.checkedAt,
                ...(typeof health['probeStartedAt'] === 'string'
                  ? { probeStartedAt: health['probeStartedAt'] }
                  : {}),
              }
            : {}),
        });
        continue;
      }
      statuses.push(
        await this.buildStatusForDeviceServer(
          entry,
          server,
          vaultSlots,
          defaultHandler,
          bound,
        ),
      );
    }
    return statuses;
  }

  private async readCollectionMcpRefs(collectionId: string): Promise<{
    mcpServers: Array<{
      serverId: string;
      configId: string;
      owner?: { type: 'organization'; organizationId: string };
    }>;
  } | null> {
    if (!SAFE_MCP_SERVER_ID_RE.test(collectionId)) return null;
    const collectionsDir = resolve(this.repository.dataRoot, 'collections');
    const collectionPath = resolve(
      collectionsDir,
      `collection-${collectionId}.json`,
    );
    if (dirname(collectionPath) !== collectionsDir) return null;
    const parseRefs = (
      raw: unknown,
    ): Array<{
      serverId: string;
      configId: string;
    }> => {
      if (!Array.isArray(raw)) return [];
      const refs: Array<{ serverId: string; configId: string }> = [];
      for (const item of raw) {
        if (
          isRecord(item) &&
          typeof item.serverId === 'string' &&
          typeof item.configId === 'string'
        ) {
          refs.push({ serverId: item.serverId, configId: item.configId });
        }
      }
      return refs;
    };
    try {
      const parsed: unknown = JSON.parse(
        await fs.readFile(collectionPath, 'utf8'),
      );
      if (isRecord(parsed) && isRecord(parsed.collection)) {
        return { mcpServers: parseRefs(parsed.collection.mcpServers) };
      }
    } catch {}
    const collectionsIndexExists = await fs
      .access(join(collectionsDir, 'index.json'))
      .then(
        () => true,
        () => false,
      );
    if (collectionsIndexExists) return null;
    const bundlesDir = resolve(this.repository.dataRoot, 'bundles');
    const bundlePath = resolve(bundlesDir, `bundle-${collectionId}.json`);
    if (dirname(bundlePath) !== bundlesDir) return null;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(bundlePath, 'utf8'));
      if (isRecord(parsed) && isRecord(parsed.bundle)) {
        return { mcpServers: parseRefs(parsed.bundle.mcpServers) };
      }
    } catch {
      return null;
    }
    return null;
  }

  async listDetected(
    selections: CatalogMcpServerDetectedSelections,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerDetectedListResult> {
    const warnings: string[] = [];
    const defaultHandler = await this.repository.readDefaultHttpAuthHandler();

    const standaloneRefs = new Map<
      string,
      {
        serverId: string;
        configId: string;
        source: 'standalone' | 'collection';
        collectionId?: string;
        bundleId?: string;
      }
    >();

    for (const ref of selections.mcpServerRefs ?? []) {
      if (ref.owner?.type === 'organization') continue;
      standaloneRefs.set(`${ref.serverId}:${ref.configId}`, {
        serverId: ref.serverId,
        configId: ref.configId,
        source: 'standalone',
      });
    }

    const collectionIds = Array.from(
      new Set([...selections.collectionIds, ...(selections.bundleIds ?? [])]),
    );
    for (const collectionId of collectionIds) {
      const collection = await this.readCollectionMcpRefs(collectionId);
      if (!collection) {
        warnings.push(`Collection "${collectionId}" could not be loaded.`);
        continue;
      }
      for (const ref of collection.mcpServers) {
        const key = `${ref.serverId}:${ref.configId}`;
        if (!standaloneRefs.has(key)) {
          standaloneRefs.set(key, {
            serverId: ref.serverId,
            configId: ref.configId,
            source: 'collection',
            collectionId,
            bundleId: collectionId,
          });
        }
      }
    }

    if (standaloneRefs.size > 0)
      await this.repository.readRawSecretsMerger(signal);
    const servers: CatalogDetectedMcpServerInfo[] = [];
    for (const ref of standaloneRefs.values()) {
      signal?.throwIfAborted();
      let read;
      try {
        read = await this.repository.readServerRawMarked(ref.serverId);
      } catch {
        warnings.push(`MCP server "${ref.serverId}" could not be loaded.`);
        continue;
      }
      const { server } = read.file;
      const config = server.configs.find((entry) => entry.id === ref.configId);
      if (!config) {
        warnings.push(`MCP server "${ref.serverId}" could not be loaded.`);
        continue;
      }
      const definition = server.definition;
      const indexEntry = await this.repository.readAccountIndexEntry(
        definition.id,
      );
      const base: CatalogDetectedMcpServerInfo = {
        key: `${ref.source}:${definition.id}:${config.id}`,
        source: ref.source,
        serverName: definition.name,
        displayName: definition.name,
        description: definition.description.slice(0, 16_384),
        type: definition.type,
        ...(definition.url !== undefined ? { url: definition.url } : {}),
        serverId: definition.id,
        configId: config.id,
        configName: config.name,
        ...(ref.collectionId !== undefined
          ? { collectionId: ref.collectionId }
          : {}),
        ...(ref.bundleId !== undefined ? { bundleId: ref.bundleId } : {}),
        ...(definition.curated?.key !== undefined
          ? { curatedKey: definition.curated.key }
          : {}),
        ...(indexEntry?.scope !== undefined ? { scope: indexEntry.scope } : {}),
        ...(indexEntry?.authHandler !== undefined
          ? { authHandler: indexEntry.authHandler }
          : {}),
        ...(indexEntry?.accountConnectionId !== undefined
          ? { accountConnectionId: indexEntry.accountConnectionId }
          : {}),
        enabled: config.enabled,
        authStatus: 'not_configured',
        authStatusLabel: 'No auth',
        canConnect: false,
      };
      if (definition.type === 'command') {
        servers.push({
          ...base,
          authStatus: 'unsupported',
          authStatusLabel: 'Command server',
          canToggleCanopyProxy: false,
          canopyProxyEnabled: false,
        });
        continue;
      }
      const resolvedHandler = resolveHttpAuthHandlerForSelection(
        selections,
        { kind: 'standalone', serverId: definition.id, configId: config.id },
        getMcpHttpAuthDefault(definition, indexEntry, defaultHandler),
      );
      const handler = resolvedHandler.handler;
      const source: 'default' | 'server' | 'override' =
        resolvedHandler.source === 'override'
          ? 'override'
          : definition.httpAuthHandler !== undefined
            ? 'server'
            : 'default';
      const withHandler: CatalogDetectedMcpServerInfo = {
        ...base,
        canToggleCanopyProxy:
          handler !== 'account' && indexEntry?.scope !== 'account',
        authHandler: handler,
        canopyProxyEnabled: handler === 'canopy',
        httpAuthHandler: handler,
        httpAuthHandlerSource: source,
      };
      if (handler === 'provider') {
        servers.push({
          ...withHandler,
          authStatus: 'not_configured',
          authStatusLabel: 'Agent provider',
          canConnect: false,
        });
      } else if (mcpServerConfigHasAuthToken(config, read.vaultSlots)) {
        servers.push({
          ...withHandler,
          authStatus: 'connected',
          authStatusLabel: 'Bearer token',
        });
      } else if (definition.oauth) {
        servers.push({
          ...withHandler,
          authStatus: 'not_connected',
          authStatusLabel: 'Not connected',
          canConnect: true,
          connectLabel: 'Connect',
        });
      } else {
        servers.push({
          ...withHandler,
          authStatusLabel: 'Not checked',
          ...(config.enabled && definition.url
            ? { canConnect: true, connectLabel: 'Connect' }
            : {}),
        });
      }
    }

    return { servers, warnings };
  }
}
