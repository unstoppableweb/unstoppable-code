import { createHash } from 'node:crypto';
import {
  MCP_ACCEPT_HEADER,
  readMcpJsonRpcMessage,
} from '@canopy/mcp-oauth-core';
import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';

export interface AuthorizationChallenge {
  resourceMetadataUrl?: string;
  scopes?: string[];
}

export interface McpHttpOAuthProbeResult {
  requirement: 'oauth' | 'none' | 'unknown';
  requiresOAuth: boolean;
  challenge: AuthorizationChallenge;
}

const MAX_PROBE_CACHE_ENTRIES = 256;

export function standaloneMcpOAuthProbeCacheKey(
  definition: Pick<
    McpServerDefinitionData,
    'id' | 'url' | 'headers' | 'updatedAt'
  >,
  config: Pick<McpServerConfigData, 'id' | 'extraHeaders' | 'updatedAt'>,
): string {
  const headerNames = new Set<string>();
  for (const name of Object.keys(definition.headers ?? {}))
    headerNames.add(name.toLowerCase());
  for (const name of Object.keys(config.extraHeaders))
    headerNames.add(name.toLowerCase());
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        definition.url,
        definition.id,
        config.id,
        Array.from(headerNames).sort(),
        definition.updatedAt,
        config.updatedAt,
      ]),
    )
    .digest('hex');
  return `standalone-v2:${digest}`;
}

export function mcpHttpOAuthProbeCacheKey(
  mcpUrl: string,
  headers: Record<string, string>,
): string {
  const normalizedHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const normalizedName = name.toLowerCase();
    normalizedHeaders[normalizedName] = value;
  }

  return createHash('sha256')
    .update(
      JSON.stringify({
        mcpUrl,
        headers: Object.entries(normalizedHeaders).sort(([left], [right]) =>
          left.localeCompare(right),
        ),
      }),
    )
    .digest('hex');
}

function setProbeCacheEntry(
  oauthProbeCache: Map<string, McpHttpOAuthProbeResult>,
  cacheKey: string,
  result: McpHttpOAuthProbeResult,
): void {
  oauthProbeCache.set(cacheKey, result);
  if (oauthProbeCache.size > MAX_PROBE_CACHE_ENTRIES) {
    const oldest = oauthProbeCache.keys().next().value;
    if (typeof oldest === 'string') {
      oauthProbeCache.delete(oldest);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidInitializeResponse(value: unknown): boolean {
  if (
    !isRecord(value) ||
    value.jsonrpc !== '2.0' ||
    value.id !== 1 ||
    value.error !== undefined
  ) {
    return false;
  }
  const result = value.result;
  if (!isRecord(result) || typeof result.protocolVersion !== 'string') {
    return false;
  }
  const capabilities = result.capabilities;
  const serverInfo = result.serverInfo;
  return (
    isRecord(capabilities) &&
    isRecord(serverInfo) &&
    typeof serverInfo.name === 'string' &&
    typeof serverInfo.version === 'string'
  );
}

function splitScopes(value: string | undefined): string[] {
  return value
    ? value
        .split(/\s+/)
        .map((scope) => scope.trim())
        .filter((scope) => scope.length > 0)
    : [];
}

function parseWwwAuthenticateHeader(
  header: string | null,
): AuthorizationChallenge {
  if (!header) {
    return {};
  }

  const match = header.match(/Bearer\s+(.+)/i);
  if (!match) {
    return {};
  }

  const params: Record<string, string> = {};
  const pattern = /([a-zA-Z_][a-zA-Z0-9_-]*)=(?:"([^"]*)"|([^,\s]+))/g;
  let paramMatch: RegExpExecArray | null = pattern.exec(match[1]);
  while (paramMatch) {
    params[paramMatch[1]] = paramMatch[2] ?? paramMatch[3] ?? '';
    paramMatch = pattern.exec(match[1]);
  }

  return {
    resourceMetadataUrl: params.resource_metadata,
    scopes: splitScopes(params.scope),
  };
}

export interface McpHttpOAuthProbeOptions {
  readonly clientName: string;
  readonly noteEgress?: (url: URL) => void;
}

export interface McpHttpOAuthProbeRequestOptions {
  readonly cacheOnly?: boolean;
  readonly cacheKey?: string;
}

export interface McpHttpOAuthProbe {
  probeMcpHttpOAuthRequirement(
    mcpUrl: string,
    headers?: Record<string, string>,
    timeoutMs?: number,
    options?: McpHttpOAuthProbeRequestOptions,
  ): Promise<McpHttpOAuthProbeResult>;
  probeMcpHttpOAuthRequirementUncached(
    mcpUrl: string,
    headers?: Record<string, string>,
    timeoutMs?: number,
  ): Promise<McpHttpOAuthProbeResult>;
  recordMcpHttpOAuthRequirement(
    cacheKey: string,
    requirement: 'oauth' | 'none',
  ): void;
}

export function createMcpHttpOAuthProbe(
  options: McpHttpOAuthProbeOptions,
): McpHttpOAuthProbe {
  const oauthProbeCache = new Map<string, McpHttpOAuthProbeResult>();
  return {
    async probeMcpHttpOAuthRequirement(
      mcpUrl,
      headers = {},
      timeoutMs = 3_000,
      probeOptions = {},
    ) {
      const cacheKey =
        probeOptions.cacheKey ?? mcpHttpOAuthProbeCacheKey(mcpUrl, headers);
      if (probeOptions.cacheOnly) {
        return (
          oauthProbeCache.get(cacheKey) ?? {
            requirement: 'unknown',
            requiresOAuth: false,
            challenge: {},
          }
        );
      }
      return probeMcpHttpOAuthRequirementInternal(
        options,
        oauthProbeCache,
        mcpUrl,
        headers,
        timeoutMs,
        cacheKey,
      );
    },
    probeMcpHttpOAuthRequirementUncached(
      mcpUrl,
      headers = {},
      timeoutMs = 3_000,
    ) {
      return probeMcpHttpOAuthRequirementInternal(
        options,
        oauthProbeCache,
        mcpUrl,
        headers,
        timeoutMs,
        undefined,
      );
    },
    recordMcpHttpOAuthRequirement(cacheKey, requirement) {
      setProbeCacheEntry(oauthProbeCache, cacheKey, {
        requirement,
        requiresOAuth: requirement === 'oauth',
        challenge: {},
      });
    },
  };
}

async function probeMcpHttpOAuthRequirementInternal(
  options: McpHttpOAuthProbeOptions,
  oauthProbeCache: Map<string, McpHttpOAuthProbeResult>,
  mcpUrl: string,
  headers: Record<string, string>,
  timeoutMs: number,
  cacheKey: string | undefined,
): Promise<McpHttpOAuthProbeResult> {
  const cached =
    cacheKey === undefined ? undefined : oauthProbeCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const controller = new AbortController();
  const timeout = setTimeout((): void => {
    controller.abort();
  }, timeoutMs);

  try {
    const requestUrl = new URL(mcpUrl);
    options.noteEgress?.(requestUrl);
    const response = await fetch(requestUrl, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        Accept: MCP_ACCEPT_HEADER,
      },
      signal: controller.signal,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: {
            name: `${options.clientName}-oauth-discovery`,
            version: '1.0.0',
          },
        },
      }),
    });
    try {
      const authenticateHeader = response.headers.get('www-authenticate');
      const challenge = parseWwwAuthenticateHeader(authenticateHeader);
      const requiresOAuth =
        (response.status === 401 || response.status === 403) &&
        /Bearer/i.test(authenticateHeader ?? '');
      let requirement: McpHttpOAuthProbeResult['requirement'] = 'unknown';
      if (requiresOAuth) {
        requirement = 'oauth';
      } else if (response.ok && !response.redirected) {
        try {
          const { message } = await readMcpJsonRpcMessage(response);
          requirement = isValidInitializeResponse(message) ? 'none' : 'unknown';
        } catch {
          requirement = 'unknown';
        }
      }
      const result: McpHttpOAuthProbeResult = {
        requirement,
        requiresOAuth,
        challenge,
      };
      if (cacheKey !== undefined && requirement !== 'unknown') {
        setProbeCacheEntry(oauthProbeCache, cacheKey, result);
      }
      return result;
    } finally {
      await response.body?.cancel().catch(() => undefined);
    }
  } catch {
    return {
      requirement: 'unknown',
      requiresOAuth: false,
      challenge: {},
    };
  } finally {
    clearTimeout(timeout);
  }
}
