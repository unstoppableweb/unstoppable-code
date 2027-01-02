import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  McpOAuthConfigData,
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import { isPathInside } from '../path-safety';

type HeaderEnvironment = Readonly<Record<string, string | undefined>>;

const SYNTHETIC_TIMESTAMP = '1970-01-01T00:00:00.000Z';

export interface PluginMcpAuthIdentity {
  marketplaceId: string;
  pluginName: string;
  serverName: string;
  authNamespace?: 'codex';
}

export interface PluginHttpMcpServerForAuth {
  definition: McpServerDefinitionData;
  config: McpServerConfigData;
  headers: Record<string, string>;
  missingAuthEnvVars: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const entry = value[key];
  return typeof entry === 'string' && entry.trim().length > 0
    ? entry.trim()
    : undefined;
}

function readBoolean(
  value: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const entry = value[key];
  return typeof entry === 'boolean' ? entry : undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const result = value.filter((entry): entry is string => {
      return typeof entry === 'string' && entry.trim().length > 0;
    });
    return result.length > 0 ? result : undefined;
  }

  if (typeof value === 'string') {
    const result = value
      .split(/\s+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    return result.length > 0 ? result : undefined;
  }

  return undefined;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

function hasStringRecordEntries(
  value: unknown,
): value is Record<string, string> {
  return isStringRecord(value) && Object.keys(value).length > 0;
}

function isAuthHeaderName(name: string): boolean {
  const normalized = name.toLowerCase();
  return (
    normalized === 'authorization' ||
    normalized === 'proxy-authorization' ||
    normalized.includes('api-key') ||
    normalized.includes('api_key') ||
    normalized.includes('token') ||
    normalized.includes('secret')
  );
}

function hasAuthHeader(value: unknown): boolean {
  return (
    hasStringRecordEntries(value) &&
    Object.keys(value).some((name) => isAuthHeaderName(name))
  );
}

export function hasPluginManagedAuth(
  rawValue: Record<string, unknown>,
): boolean {
  return (
    hasAuthHeader(rawValue.headers) ||
    hasAuthHeader(rawValue.http_headers) ||
    hasAuthHeader(rawValue.env_http_headers) ||
    typeof rawValue.bearer_token_env_var === 'string'
  );
}

export function hasPluginOAuthLikeMetadata(
  rawValue: Record<string, unknown>,
): boolean {
  return (
    isRecord(rawValue.oauth) ||
    typeof rawValue.authorizationUrl === 'string' ||
    typeof rawValue.authorization_url === 'string' ||
    typeof rawValue.tokenUrl === 'string' ||
    typeof rawValue.token_url === 'string' ||
    typeof rawValue.clientId === 'string' ||
    typeof rawValue.client_id === 'string'
  );
}
const PLUGIN_MCP_HEADER_FIELDS = [
  'headers',
  'http_headers',
  'env_http_headers',
  'bearer_token_env_var',
] as const;

export function declaresPluginMcpHeaders(
  rawValue: Record<string, unknown>,
): boolean {
  return PLUGIN_MCP_HEADER_FIELDS.some(
    (field): boolean => rawValue[field] !== undefined,
  );
}

export function resolvePluginHttpHeaders(
  rawValue: Record<string, unknown>,
  environment: HeaderEnvironment = process.env,
): {
  headers: Record<string, string>;
  missingEnvVars: string[];
} {
  const headers: Record<string, string> = {};
  const missingEnvVars: string[] = [];

  if (isStringRecord(rawValue.headers)) {
    Object.assign(headers, rawValue.headers);
  }
  if (isStringRecord(rawValue.http_headers)) {
    Object.assign(headers, rawValue.http_headers);
  }

  const bearerTokenEnvVar = readString(rawValue, 'bearer_token_env_var');
  if (bearerTokenEnvVar) {
    const token = environment[bearerTokenEnvVar];
    if (token && token.trim().length > 0) {
      headers.Authorization = `Bearer ${token}`;
    } else {
      missingEnvVars.push(bearerTokenEnvVar);
    }
  }

  if (isStringRecord(rawValue.env_http_headers)) {
    for (const [headerName, envVarName] of Object.entries(
      rawValue.env_http_headers,
    )) {
      const value = environment[envVarName];
      if (value && value.trim().length > 0) {
        headers[headerName] = value;
      } else {
        missingEnvVars.push(envVarName);
      }
    }
  }

  return {
    headers,
    missingEnvVars,
  };
}

function getLegacyPluginMcpOAuthIds(identity: PluginMcpAuthIdentity): {
  serverId: string;
  configId: string;
} {
  const digest = createHash('sha256')
    .update(
      `${identity.marketplaceId}\0${identity.pluginName}\0${identity.serverName}${identity.authNamespace ? `\0${identity.authNamespace}` : ''}`,
    )
    .digest('hex');
  return {
    serverId: digest.slice(0, 32),
    configId: digest.slice(32, 64),
  };
}

function canonicalPluginMcpAuthDeclaration(
  rawValue: Record<string, unknown>,
  normalizeEquivalentValues = true,
): string {
  let url = readString(rawValue, 'url') ?? '';
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    url = parsed.toString();
  } catch {}
  const headers = {
    ...(isStringRecord(rawValue.headers) ? rawValue.headers : {}),
    ...(isStringRecord(rawValue.http_headers) ? rawValue.http_headers : {}),
  };
  const sortedHeaders = (value: Record<string, string>): object => {
    const entries = new Map<string, string[]>();
    for (const [name, content] of Object.entries(value)) {
      const key = normalizeEquivalentValues ? name.toLowerCase() : name;
      const values = entries.get(key) ?? [];
      values.push(content);
      entries.set(key, values);
    }
    return Object.fromEntries(
      Array.from(entries)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, values]) => [
          name,
          values.length === 1 ? values[0] : values,
        ]),
    );
  };
  const oauth = parsePluginOAuthConfig(rawValue);
  if (normalizeEquivalentValues && oauth.scopes) {
    oauth.scopes = Array.from(
      new Set(oauth.scopes.map((scope) => scope.trim())),
    ).sort();
  }
  return JSON.stringify({
    url,
    oauth,
    headers: sortedHeaders(headers),
    envHeaders: sortedHeaders(
      isStringRecord(rawValue.env_http_headers)
        ? rawValue.env_http_headers
        : {},
    ),
    bearerTokenEnvVar: readString(rawValue, 'bearer_token_env_var'),
  });
}

function getPluginMcpOAuthIds(
  identity: PluginMcpAuthIdentity,
  rawValue: Record<string, unknown>,
  normalizeEquivalentValues = true,
): { serverId: string; configId: string } {
  const declaration = canonicalPluginMcpAuthDeclaration(
    rawValue,
    normalizeEquivalentValues,
  );
  const digest = createHash('sha256')
    .update(
      `${identity.marketplaceId}\0${identity.pluginName}\0${identity.serverName}\0oauth-v2\0${declaration}`,
    )
    .digest('hex');
  return { serverId: digest.slice(0, 32), configId: digest.slice(32, 64) };
}

function getPreviousDeclarationPluginMcpOAuthIds(
  identity: PluginMcpAuthIdentity,
  rawValue: Record<string, unknown>,
): { serverId: string; configId: string } {
  return getPluginMcpOAuthIds(identity, rawValue, false);
}

function parsePluginOAuthConfig(
  rawValue: Record<string, unknown>,
): McpOAuthConfigData {
  const rawOAuth = isRecord(rawValue.oauth) ? rawValue.oauth : {};
  const scopes =
    readStringArray(rawOAuth.scopes) ??
    readStringArray(rawOAuth.scope) ??
    readStringArray(rawValue.scopes) ??
    readStringArray(rawValue.scope);

  return {
    clientId:
      readString(rawOAuth, 'clientId') ??
      readString(rawOAuth, 'client_id') ??
      readString(rawValue, 'clientId') ??
      readString(rawValue, 'client_id'),
    clientSecret:
      readString(rawOAuth, 'clientSecret') ??
      readString(rawOAuth, 'client_secret') ??
      readString(rawValue, 'clientSecret') ??
      readString(rawValue, 'client_secret'),
    authorizationUrl:
      readString(rawOAuth, 'authorizationUrl') ??
      readString(rawOAuth, 'authorization_url') ??
      readString(rawValue, 'authorizationUrl') ??
      readString(rawValue, 'authorization_url'),
    tokenUrl:
      readString(rawOAuth, 'tokenUrl') ??
      readString(rawOAuth, 'token_url') ??
      readString(rawValue, 'tokenUrl') ??
      readString(rawValue, 'token_url'),
    scopes,
    audience:
      readString(rawOAuth, 'audience') ?? readString(rawValue, 'audience'),
    usePkce:
      readBoolean(rawOAuth, 'usePkce') ??
      readBoolean(rawOAuth, 'use_pkce') ??
      readBoolean(rawValue, 'usePkce') ??
      readBoolean(rawValue, 'use_pkce') ??
      true,
  };
}

function pluginRegisteredCallback(
  rawValue: Record<string, unknown>,
): Pick<McpOAuthConfigData, 'callbackPort' | 'vendorRegisteredRedirect'> {
  const rawOAuth = isRecord(rawValue.oauth) ? rawValue.oauth : {};
  const port = rawOAuth.callbackPort ?? rawOAuth.callback_port;
  return typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65_535
    ? { callbackPort: port, vendorRegisteredRedirect: true }
    : {};
}

function getLegacyPluginMcpAuthNamespace(
  rawValue: Record<string, unknown>,
  primary: Record<string, unknown> | undefined,
  environment?: HeaderEnvironment,
): 'codex' | undefined {
  if (!primary) return 'codex';
  const authDefinition = (value: Record<string, unknown>): unknown => {
    const url = readString(value, 'url');
    if (!url || (value.type && value.type !== 'http')) return value;
    return {
      url,
      ...resolvePluginHttpHeaders(value, environment),
      oauth: parsePluginOAuthConfig(value),
    };
  };
  return isDeepStrictEqual(authDefinition(rawValue), authDefinition(primary))
    ? undefined
    : 'codex';
}

function getPluginMcpAuthNamespace(
  rawValue: Record<string, unknown>,
  primary: Record<string, unknown> | undefined,
): 'codex' | undefined {
  if (!primary) return 'codex';
  const isHttp = (value: Record<string, unknown>): boolean =>
    Boolean(readString(value, 'url')) && (!value.type || value.type === 'http');
  const equivalent =
    isHttp(rawValue) && isHttp(primary)
      ? canonicalPluginMcpAuthDeclaration(rawValue) ===
        canonicalPluginMcpAuthDeclaration(primary)
      : isDeepStrictEqual(rawValue, primary);
  return equivalent ? undefined : 'codex';
}

export function buildPluginHttpMcpServerForAuth(
  identity: PluginMcpAuthIdentity,
  rawValue: Record<string, unknown>,
  forceOAuth: boolean,
  environment?: HeaderEnvironment,
): PluginHttpMcpServerForAuth | null {
  const url = readString(rawValue, 'url');
  if (!url || (rawValue.type && rawValue.type !== 'http')) {
    return null;
  }

  const ids = getPluginMcpOAuthIds(identity, rawValue);
  const oauth =
    hasPluginOAuthLikeMetadata(rawValue) || forceOAuth
      ? {
          ...parsePluginOAuthConfig(rawValue),
          ...pluginRegisteredCallback(rawValue),
        }
      : undefined;
  const resolvedHeaders = resolvePluginHttpHeaders(rawValue, environment);

  return {
    definition: {
      id: ids.serverId,
      name: identity.serverName,
      description: '',
      type: 'http',
      url,
      headers: resolvedHeaders.headers,
      oauth,
      createdAt: SYNTHETIC_TIMESTAMP,
      updatedAt: SYNTHETIC_TIMESTAMP,
    },
    config: {
      id: ids.configId,
      name: 'Plugin',
      description: '',
      enabled: true,
      envVars: {},
      extraArgs: [],
      extraHeaders: {},
      createdAt: SYNTHETIC_TIMESTAMP,
      updatedAt: SYNTHETIC_TIMESTAMP,
    },
    headers: resolvedHeaders.headers,
    missingAuthEnvVars: resolvedHeaders.missingEnvVars,
  };
}

export function pluginMcpOAuthProbeInputs(
  identity: PluginMcpAuthIdentity,
  rawValue: Record<string, unknown>,
  environment?: HeaderEnvironment,
): { url: string; headers: Record<string, string> } | null {
  if (hasPluginManagedAuth(rawValue) || hasPluginOAuthLikeMetadata(rawValue))
    return null;
  const server = buildPluginHttpMcpServerForAuth(
    identity,
    rawValue,
    false,
    environment,
  );
  return server?.definition.url
    ? { url: server.definition.url, headers: server.headers }
    : null;
}

export function pluginMcpHeaderEnvironmentNames(
  rawValue: Record<string, unknown>,
): string[] {
  const bearer = readString(rawValue, 'bearer_token_env_var');
  return [
    ...(bearer ? [bearer] : []),
    ...(isStringRecord(rawValue.env_http_headers)
      ? Object.values(rawValue.env_http_headers)
      : []),
  ];
}

function extractPluginMcpServers(
  config: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const servers = isRecord(config.mcpServers) ? config.mcpServers : config;
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, value] of Object.entries(servers))
    if (isRecord(value)) result[name] = value;
  return result;
}

export function readPluginMcpConfigObjects(
  pluginPath: string,
  manifest: { readonly mcpServers?: unknown } | null,
  readJson: (file: string) => unknown,
): Record<string, Record<string, unknown>> {
  const read = (file: string): Record<string, Record<string, unknown>> => {
    const config = readJson(file);
    return isRecord(config) ? extractPluginMcpServers(config) : {};
  };
  const declared = manifest?.mcpServers;
  if (typeof declared === 'string' && declared) {
    const file = resolve(pluginPath, declared);
    return isPathInside(pluginPath, file) ? read(file) : {};
  }
  if (Array.isArray(declared)) {
    const merged: Record<string, Record<string, unknown>> = {};
    for (const entry of declared) {
      if (typeof entry !== 'string') continue;
      const file = resolve(pluginPath, entry);
      if (isPathInside(pluginPath, file)) Object.assign(merged, read(file));
    }
    return merged;
  }
  return isRecord(declared)
    ? extractPluginMcpServers(declared)
    : read(join(pluginPath, '.mcp.json'));
}

export interface PluginMcpAliasSource {
  readonly serverId: string;
  readonly configId: string;
  readonly allowDiscoveredClient: boolean;
}

export interface PluginMcpAuthEntry {
  readonly identity: PluginMcpAuthIdentity;
  readonly server: PluginHttpMcpServerForAuth | null;
  readonly aliasSources: readonly PluginMcpAliasSource[];
}

export function resolvePluginMcpAuthEntry(input: {
  readonly marketplaceId: string;
  readonly pluginName: string;
  readonly serverName: string;
  readonly provider: 'claude' | 'codex';
  readonly rawValue: Record<string, unknown>;
  readonly primary?: Record<string, unknown>;
  readonly comparesPrimary: boolean;
  readonly environment?: HeaderEnvironment;
}): PluginMcpAuthEntry {
  const { rawValue, primary, environment } = input;
  const codex = input.provider === 'codex';
  const compares = codex && input.comparesPrimary;
  const authNamespace = compares
    ? getPluginMcpAuthNamespace(rawValue, primary)
    : undefined;
  const identity: PluginMcpAuthIdentity = {
    marketplaceId: input.marketplaceId,
    pluginName: input.pluginName,
    serverName: input.serverName,
    authNamespace,
  };
  const server = buildPluginHttpMcpServerForAuth(
    identity,
    rawValue,
    true,
    environment,
  );
  if (!server) return { identity, server, aliasSources: [] };
  const legacyNamespace = compares
    ? getLegacyPluginMcpAuthNamespace(rawValue, primary, environment)
    : undefined;
  const aliasSources: PluginMcpAliasSource[] = [
    {
      ...getPreviousDeclarationPluginMcpOAuthIds(identity, rawValue),
      allowDiscoveredClient: true,
    },
    {
      ...getLegacyPluginMcpOAuthIds({
        ...identity,
        authNamespace: legacyNamespace,
      }),
      allowDiscoveredClient: true,
    },
  ];
  if (codex && primary && authNamespace === undefined)
    aliasSources.push({
      ...getPreviousDeclarationPluginMcpOAuthIds(identity, primary),
      allowDiscoveredClient: true,
    });
  if (codex)
    aliasSources.push({
      ...getLegacyPluginMcpOAuthIds({
        ...identity,
        authNamespace: legacyNamespace ? undefined : 'codex',
      }),
      allowDiscoveredClient: false,
    });
  return { identity, server, aliasSources };
}

export function pluginMcpAliasesNeedAdoption(
  server: PluginHttpMcpServerForAuth,
  sources: readonly PluginMcpAliasSource[],
): boolean {
  return sources.some(
    (source) =>
      source.serverId !== server.definition.id ||
      source.configId !== server.config.id,
  );
}
