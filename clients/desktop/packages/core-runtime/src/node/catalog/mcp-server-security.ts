import {
  hasMcpServerVaultSlots,
  isMcpServerCommandAllowed,
  isMcpServerVaultSlot,
  mcpServerCommandRefusal,
  NO_MCP_SERVER_VAULT_SLOTS,
  type McpServerVaultSlots,
  type McpOAuthConfigData,
  type McpServerConfigData,
  type McpServerData,
  type McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import type { CatalogMcpServerFileView } from '@canopy/protocol/canopy-core';
import { storedSecretRef } from '../execution-secrets/stored-secret-ref';

export const SAFE_MCP_SERVER_ID_RE = /^[a-f0-9-]+$/;

export function mcpIndexRowHasDefinition(
  id: string,
  definitionNames: ReadonlySet<string>,
): boolean {
  return (
    !/^[a-f0-9-]{1,256}$/.test(id) ||
    definitionNames.has(`server-${id}.json`.toLowerCase())
  );
}

export const MCP_DANGEROUS_FLAGS: ReadonlySet<string> = new Set([
  '--eval',
  '-e',
  '-c',
  '--exec',
  '--import',
  '-p',
  '--print',
  '--input-type=module',
  '--experimental-loader',
  '--require',
  '-r',
]);

export const MCP_SHELL_METACHARACTERS: readonly string[] = [
  '&',
  '|',
  '>',
  '<',
  '^',
  '%',
  ';',
  '$',
  '`',
  '\n',
  '\r',
];

const BLOCKED_ENV_KEYS: ReadonlySet<string> = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'PYTHONSTARTUP',
  'PYTHONPATH',
]);

export function isMcpServerCommandSafe(command: string | undefined): boolean {
  return isMcpServerCommandAllowed(command);
}

export function mcpServerCommandRefusalMessage(command: string): string {
  return mcpServerCommandRefusal(command) ?? `${command} can't start a server.`;
}

export function areMcpServerArgsSafe(
  args: readonly string[] | undefined,
): boolean {
  if (!args || args.length === 0) return true;
  if (args.some((arg) => MCP_DANGEROUS_FLAGS.has(arg))) return false;
  if (
    args.some((arg) =>
      MCP_SHELL_METACHARACTERS.some((char) => arg.includes(char)),
    )
  ) {
    return false;
  }
  return true;
}

export function sanitizeMcpServerEnvVars(
  envVars: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(envVars).filter(
      ([key]) => !BLOCKED_ENV_KEYS.has(key.toUpperCase()),
    ),
  );
}

export function validateMcpCommandDefinition(
  definition: McpServerDefinitionData,
  configs: readonly McpServerConfigData[],
): void {
  if (!definition.command) {
    throw new Error('Command server command is required');
  }
  if (!isMcpServerCommandSafe(definition.command)) {
    throw new Error(mcpServerCommandRefusalMessage(definition.command));
  }
  if (!areMcpServerArgsSafe(definition.args)) {
    throw new Error(
      'Command args contain dangerous flags or shell metacharacters',
    );
  }
  for (const config of configs) {
    if (!areMcpServerArgsSafe(config.extraArgs)) {
      throw new Error(
        `Config '${config.name}' args contain dangerous flags or shell metacharacters`,
      );
    }
  }
}

export function validateMcpHttpDefinition(
  definition: McpServerDefinitionData,
): void {
  if (!definition.url?.trim()) {
    throw new Error('HTTP server URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(definition.url);
  } catch {
    throw new Error('HTTP server URL is not a valid URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('HTTP server URL must use http:// or https://');
  }
}

export function validateMcpOAuthDefinition(
  definition: McpServerDefinitionData,
): void {
  if (!definition.oauth) return;
  if (definition.type !== 'http') {
    throw new Error('OAuth is only supported for HTTP MCP servers.');
  }
  if (
    definition.oauth.clientId !== undefined &&
    typeof definition.oauth.clientId !== 'string'
  ) {
    throw new Error('OAuth client ID must be a string.');
  }
  if (
    definition.oauth.clientSecret !== undefined &&
    typeof definition.oauth.clientSecret !== 'string'
  ) {
    throw new Error('OAuth client secret must be a string.');
  }
  if (
    definition.oauth.callbackPort !== undefined &&
    (!Number.isInteger(definition.oauth.callbackPort) ||
      definition.oauth.callbackPort < 1 ||
      definition.oauth.callbackPort > 65_535)
  ) {
    throw new Error('OAuth callback port must be an integer from 1 to 65535.');
  }
  if (
    typeof definition.oauth.clientSecret === 'string' &&
    definition.oauth.clientSecret.trim().length > 0
  ) {
    throw new Error(
      'Standalone MCP OAuth client secrets are not supported because they would be stored unencrypted.',
    );
  }
  if (
    definition.oauth.scopes !== undefined &&
    (!Array.isArray(definition.oauth.scopes) ||
      definition.oauth.scopes.some((scope) => typeof scope !== 'string'))
  ) {
    throw new Error('OAuth scopes must be an array of strings.');
  }
  if (
    definition.oauth.usePkce !== undefined &&
    typeof definition.oauth.usePkce !== 'boolean'
  ) {
    throw new Error('OAuth PKCE setting must be a boolean.');
  }
  try {
    if (definition.oauth.authorizationUrl !== undefined) {
      const authorizationUrl = new URL(definition.oauth.authorizationUrl);
      if (!['http:', 'https:'].includes(authorizationUrl.protocol)) {
        throw new Error('Invalid OAuth URL protocol');
      }
    }
    if (definition.oauth.tokenUrl !== undefined) {
      const tokenUrl = new URL(definition.oauth.tokenUrl);
      if (!['http:', 'https:'].includes(tokenUrl.protocol)) {
        throw new Error('Invalid OAuth URL protocol');
      }
    }
  } catch {
    throw new Error(
      'OAuth authorization and token URLs must be valid HTTP or HTTPS URLs.',
    );
  }
}

export interface McpStoredSecretValue {
  kind: 'stored-secret';
  ref: string;
}

export type McpSecretValueInput = string | McpStoredSecretValue;
export type McpServerDataView = McpServerData<McpSecretValueInput>;
export type McpServerDefinitionView =
  McpServerDefinitionData<McpSecretValueInput>;

export type McpStoredSecretErrorCode =
  | 'stored_secret_unknown'
  | 'stored_secret_destination_changed';

export class McpStoredSecretError extends Error {
  constructor(
    readonly code: McpStoredSecretErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StoredSecretError';
  }
}

function isStoredSecretValue(value: unknown): value is McpStoredSecretValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    value.kind === 'stored-secret' &&
    'ref' in value &&
    typeof value.ref === 'string'
  );
}

function toStoredSecretValue(
  serverId: string,
  slot: string,
  value: string,
  marked: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): McpSecretValueInput {
  if (value.length === 0 && !isMcpServerVaultSlot(marked, slot)) return '';
  return {
    kind: 'stored-secret',
    ref: storedSecretRef('mcp.server', serverId, slot),
  };
}

function urlOrigin(url: string | undefined): string | null {
  if (url === undefined || url.trim().length === 0) return null;
  try {
    return new URL(url.trim()).origin;
  } catch {
    return url.trim();
  }
}

function httpDestination<S>(definition: McpServerDefinitionData<S>): string {
  return JSON.stringify([
    'http',
    urlOrigin(definition.url),
    urlOrigin(definition.oauth?.authorizationUrl),
    urlOrigin(definition.oauth?.tokenUrl),
  ]);
}

function commandDestination<S>(
  definition: McpServerDefinitionData<S>,
  config: Pick<McpServerConfigData<S>, 'extraArgs'>,
): string {
  return JSON.stringify([
    'command',
    definition.command ?? null,
    definition.args ?? [],
    config.extraArgs,
  ]);
}

function configDestination<S>(
  definition: McpServerDefinitionData<S>,
  config: Pick<McpServerConfigData<S>, 'extraArgs'>,
): string {
  return definition.type === 'command'
    ? commandDestination(definition, config)
    : httpDestination(definition);
}

export const MCP_OAUTH_CLIENT_SECRET_SLOT = 'definition/oauth/clientSecret';

const SECRET_SLOTS = {
  header: (name: string): string => `definition/headers/${name}`,
  clientSecret: MCP_OAUTH_CLIENT_SECRET_SLOT,
  envVar: (configId: string, key: string): string =>
    `config/${configId}/envVars/${key}`,
  extraHeader: (configId: string, name: string): string =>
    `config/${configId}/extraHeaders/${name}`,
  authToken: (configId: string): string => `config/${configId}/authToken`,
};

function mapRecord<A, B>(
  record: Record<string, A> | undefined,
  map: (key: string, value: A) => B,
): Record<string, B> | undefined {
  if (record === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, map(key, value)]),
  );
}

function projectMcpServerOAuthView(
  id: string,
  oauth: McpOAuthConfigData,
  marked: McpServerVaultSlots,
): NonNullable<McpServerDefinitionView['oauth']> {
  return {
    ...(oauth.clientId !== undefined ? { clientId: oauth.clientId } : {}),
    ...(oauth.clientSecret !== undefined
      ? {
          clientSecret: toStoredSecretValue(
            id,
            SECRET_SLOTS.clientSecret,
            oauth.clientSecret,
            marked,
          ),
        }
      : {}),
    ...(oauth.callbackPort !== undefined
      ? { callbackPort: oauth.callbackPort }
      : {}),
    ...(oauth.vendorRegisteredRedirect !== undefined
      ? { vendorRegisteredRedirect: oauth.vendorRegisteredRedirect }
      : {}),
    ...(oauth.authorizationUrl !== undefined
      ? { authorizationUrl: oauth.authorizationUrl }
      : {}),
    ...(oauth.tokenUrl !== undefined ? { tokenUrl: oauth.tokenUrl } : {}),
    ...(oauth.scopes !== undefined ? { scopes: [...oauth.scopes] } : {}),
    ...(oauth.audience !== undefined ? { audience: oauth.audience } : {}),
    ...(oauth.usePkce !== undefined ? { usePkce: oauth.usePkce } : {}),
  };
}

function projectMcpServerCuratedView(
  curated: NonNullable<McpServerDefinitionData['curated']>,
): NonNullable<McpServerDefinitionView['curated']> {
  return {
    key: curated.key,
    ...(curated.logoUrl !== undefined ? { logoUrl: curated.logoUrl } : {}),
    ...(curated.docsUrl !== undefined ? { docsUrl: curated.docsUrl } : {}),
    ...(curated.supportUrl !== undefined
      ? { supportUrl: curated.supportUrl }
      : {}),
    ...(curated.privacyPolicyUrl !== undefined
      ? { privacyPolicyUrl: curated.privacyPolicyUrl }
      : {}),
    ...(curated.authorName !== undefined
      ? { authorName: curated.authorName }
      : {}),
    ...(curated.authorUrl !== undefined
      ? { authorUrl: curated.authorUrl }
      : {}),
    ...(curated.requiresProviderAuth !== undefined
      ? { requiresProviderAuth: curated.requiresProviderAuth }
      : {}),
  };
}

export function projectMcpServerDataView(
  server: McpServerData,
  marked: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): McpServerDataView {
  const id = server.definition.id;
  const project = (slot: string, value: string): McpSecretValueInput =>
    toStoredSecretValue(id, slot, value, marked);
  const { definition } = server;
  const headers = mapRecord(definition.headers, (name, value) =>
    project(SECRET_SLOTS.header(name), value),
  );
  const projectedDefinition: McpServerDefinitionView = {
    id: definition.id,
    name: definition.name.slice(0, 512),
    description: definition.description.slice(0, 16_384),
    type: definition.type,
    ...(definition.command !== undefined
      ? { command: definition.command }
      : {}),
    ...(definition.args !== undefined ? { args: [...definition.args] } : {}),
    ...(definition.url !== undefined ? { url: definition.url } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(definition.oauth !== undefined
      ? { oauth: projectMcpServerOAuthView(id, definition.oauth, marked) }
      : {}),
    ...(definition.curated !== undefined
      ? { curated: projectMcpServerCuratedView(definition.curated) }
      : {}),
    ...(definition.httpAuthHandler !== undefined
      ? { httpAuthHandler: definition.httpAuthHandler }
      : {}),
    createdAt: definition.createdAt,
    updatedAt: definition.updatedAt,
  };
  return {
    definition: projectedDefinition,
    configs: server.configs.map((config) => ({
      id: config.id,
      name: config.name.slice(0, 512),
      description: config.description.slice(0, 16_384),
      enabled: config.enabled,
      envVars:
        mapRecord(config.envVars, (key, value) =>
          project(SECRET_SLOTS.envVar(config.id, key), value),
        ) ?? {},
      extraArgs: [...config.extraArgs],
      extraHeaders:
        mapRecord(config.extraHeaders, (name, value) =>
          project(SECRET_SLOTS.extraHeader(config.id, name), value),
        ) ?? {},
      ...(config.authToken !== undefined
        ? {
            authToken: project(
              SECRET_SLOTS.authToken(config.id),
              config.authToken,
            ),
          }
        : {}),
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
    })),
  };
}

export function projectMcpServerFileView(
  file: {
    version: 1;
    server: McpServerData;
  },
  marked: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): CatalogMcpServerFileView {
  return {
    version: file.version,
    server: projectMcpServerDataView(file.server, marked),
  };
}

export function mcpServerConfigHasAuthToken(
  config: Pick<McpServerConfigData, 'id' | 'authToken'>,
  marked: McpServerVaultSlots,
): boolean {
  if (config.authToken === undefined) return false;
  return (
    config.authToken.length > 0 ||
    isMcpServerVaultSlot(marked, SECRET_SLOTS.authToken(config.id))
  );
}

interface StoredSecretSlot {
  slot: string;
  value: string;
  destination: string;
}

export interface McpServerLazySecretSlot {
  readonly slot: string;
  readonly value: string;
  readonly destination: () => string;
}

function cachedDestination(encode: () => string): () => string {
  let destination: string | undefined;
  return () => (destination ??= encode());
}

export function* mcpServerStoredSecretSlotsLazy(
  server: McpServerData,
): Generator<McpServerLazySecretSlot> {
  const { definition } = server;
  const http = cachedDestination(() => httpDestination(definition));
  for (const [name, value] of Object.entries(definition.headers ?? {})) {
    yield { slot: SECRET_SLOTS.header(name), value, destination: http };
  }
  if (definition.oauth?.clientSecret !== undefined) {
    yield {
      slot: SECRET_SLOTS.clientSecret,
      value: definition.oauth.clientSecret,
      destination: http,
    };
  }
  for (const config of server.configs) {
    const destination = cachedDestination(() =>
      configDestination(definition, config),
    );
    for (const [key, value] of Object.entries(config.envVars ?? {})) {
      yield { slot: SECRET_SLOTS.envVar(config.id, key), value, destination };
    }
    for (const [name, value] of Object.entries(config.extraHeaders ?? {})) {
      yield {
        slot: SECRET_SLOTS.extraHeader(config.id, name),
        value,
        destination,
      };
    }
    if (config.authToken !== undefined) {
      yield {
        slot: SECRET_SLOTS.authToken(config.id),
        value: config.authToken,
        destination,
      };
    }
  }
}

function collectStoredSlots(server: McpServerData): StoredSecretSlot[] {
  return Array.from(
    mcpServerStoredSecretSlotsLazy(server),
    ({ slot, value, destination }) => ({
      slot,
      value,
      destination: destination(),
    }),
  );
}

export interface McpServerStoredSecretSlot {
  readonly slot: string;
  readonly value: string;
  readonly destination: string;
}

export function mcpServerStoredSecretSlots(
  server: McpServerData,
): readonly McpServerStoredSecretSlot[] {
  return collectStoredSlots(server);
}

export function mcpServerHasUnfilledVaultSlot(
  server: McpServerData,
  marked: McpServerVaultSlots,
): boolean {
  if (!hasMcpServerVaultSlots(marked)) return false;
  for (const { slot, value } of mcpServerStoredSecretSlotsLazy(server))
    if (value.length === 0 && isMcpServerVaultSlot(marked, slot)) return true;
  return false;
}

export function mapMcpServerStoredSecretValues(
  server: McpServerData,
  map: (slot: McpServerStoredSecretSlot) => string,
): McpServerData {
  const { definition } = server;
  const http = httpDestination(definition);
  const headers = mapRecord(definition.headers, (name, value) =>
    map({ slot: SECRET_SLOTS.header(name), value, destination: http }),
  );
  const { oauth } = definition;
  return {
    definition: {
      ...definition,
      ...(headers !== undefined ? { headers } : {}),
      ...(oauth?.clientSecret !== undefined
        ? {
            oauth: {
              ...oauth,
              clientSecret: map({
                slot: SECRET_SLOTS.clientSecret,
                value: oauth.clientSecret,
                destination: http,
              }),
            },
          }
        : {}),
    },
    configs: server.configs.map((config) => {
      const destination = configDestination(definition, config);
      const { authToken } = config;
      return {
        ...config,
        envVars:
          mapRecord(config.envVars, (key, value) =>
            map({
              slot: SECRET_SLOTS.envVar(config.id, key),
              value,
              destination,
            }),
          ) ?? {},
        extraHeaders:
          mapRecord(config.extraHeaders, (name, value) =>
            map({
              slot: SECRET_SLOTS.extraHeader(config.id, name),
              value,
              destination,
            }),
          ) ?? {},
        ...(authToken !== undefined
          ? {
              authToken: map({
                slot: SECRET_SLOTS.authToken(config.id),
                value: authToken,
                destination,
              }),
            }
          : {}),
      };
    }),
  };
}

export function mcpServerFileKeptSlots(
  server: McpServerData,
): ReadonlySet<string> {
  const kept = new Set<string>();
  for (const config of server.configs)
    for (const key of Object.keys(config.envVars ?? {}))
      kept.add(SECRET_SLOTS.envVar(config.id, key));
  return kept;
}

export function mcpServerRedactedForRevision(
  server: McpServerData,
): McpServerData {
  return mapMcpServerStoredSecretValues(server, () => '');
}

export interface McpStoredSecretVaultResolution {
  readonly marked: McpServerVaultSlots;
  readonly carried?: Set<string>;
}

const STRIPPED_SECRET_UNAVAILABLE =
  "A saved secret couldn't be read. Re-enter it, then save again.";

export function resolveMcpServerSecretInputs(
  serverId: string,
  next: McpServerDataView,
  current: McpServerData | undefined,
  vault?: McpStoredSecretVaultResolution,
): McpServerData {
  if (!Array.isArray(next.configs)) {
    throw new Error('Invalid server: configs must be an array');
  }
  const byRef = new Map<string, StoredSecretSlot>();
  const stripped = new Map<string, StoredSecretSlot>();
  if (current) {
    for (const stored of collectStoredSlots(current)) {
      const ref = storedSecretRef('mcp.server', serverId, stored.slot);
      if (stored.value.length > 0) {
        byRef.set(ref, stored);
      } else if (
        vault !== undefined &&
        isMcpServerVaultSlot(vault.marked, stored.slot)
      ) {
        stripped.set(ref, stored);
      }
    }
  }
  const resolveValue = (
    input: McpSecretValueInput,
    destination: string,
    slot: string,
  ): string => {
    if (typeof input === 'string') return input;
    if (!isStoredSecretValue(input)) {
      throw new McpStoredSecretError(
        'stored_secret_unknown',
        'A saved secret could not be found. Reload and try again.',
      );
    }
    const stored = byRef.get(input.ref);
    if (stored === undefined) {
      const unread = stripped.get(input.ref);
      if (unread !== undefined) {
        if (
          unread.slot === slot &&
          unread.destination === destination &&
          vault?.carried
        ) {
          vault.carried.add(unread.slot);
          return '';
        }
        throw new McpStoredSecretError(
          'stored_secret_destination_changed',
          unread.destination === destination
            ? STRIPPED_SECRET_UNAVAILABLE
            : 'Re-enter saved secrets after changing where this server connects or what it runs.',
        );
      }
      throw new McpStoredSecretError(
        'stored_secret_unknown',
        'A saved secret changed or was removed. Reload and try again.',
      );
    }
    if (stored.destination !== destination) {
      throw new McpStoredSecretError(
        'stored_secret_destination_changed',
        'Re-enter saved secrets after changing where this server connects or what it runs.',
      );
    }
    return stored.value;
  };
  const resolveRecord = (
    record: Record<string, McpSecretValueInput> | undefined,
    destination: string,
    slotOf: (key: string) => string,
  ): Record<string, string> | undefined =>
    mapRecord(record, (key, value) =>
      resolveValue(value, destination, slotOf(key)),
    );

  const { headers: headerInputs, oauth, ...definition } = next.definition;
  const http = httpDestination(next.definition);
  const headers = resolveRecord(headerInputs, http, SECRET_SLOTS.header);
  const resolvedOAuth =
    oauth === undefined
      ? undefined
      : ((): McpOAuthConfigData => {
          const { clientSecret, ...rest } = oauth;
          return clientSecret === undefined
            ? rest
            : {
                ...rest,
                clientSecret: resolveValue(
                  clientSecret,
                  http,
                  SECRET_SLOTS.clientSecret,
                ),
              };
        })();

  const resolved: McpServerData = {
    definition: {
      ...definition,
      ...(headers !== undefined ? { headers } : {}),
      ...(resolvedOAuth !== undefined ? { oauth: resolvedOAuth } : {}),
    },
    configs: next.configs.map((config): McpServerConfigData => {
      const destination = configDestination(next.definition, config);
      const { envVars, extraHeaders, authToken, ...rest } = config;
      return {
        ...rest,
        envVars:
          resolveRecord(envVars, destination, (key) =>
            SECRET_SLOTS.envVar(config.id, key),
          ) ?? {},
        extraHeaders:
          resolveRecord(extraHeaders, destination, (name) =>
            SECRET_SLOTS.extraHeader(config.id, name),
          ) ?? {},
        ...(authToken !== undefined
          ? {
              authToken: resolveValue(
                authToken,
                destination,
                SECRET_SLOTS.authToken(config.id),
              ),
            }
          : {}),
      };
    }),
  };
  if (vault?.carried !== undefined && vault.carried.size > 0) {
    const seen = new Set<string>();
    for (const { slot } of mcpServerStoredSecretSlotsLazy(resolved)) {
      if (seen.has(slot) && vault.carried.has(slot))
        throw new McpStoredSecretError(
          'stored_secret_destination_changed',
          STRIPPED_SECRET_UNAVAILABLE,
        );
      seen.add(slot);
    }
  }
  return resolved;
}

const CONTROLLER_SAFE_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'ref',
  'branch',
  'tag',
  'tab',
  'view',
  'page',
  'lang',
  'locale',
]);

const SCHEME_PREFIX = /^([A-Za-z][A-Za-z0-9+.-]*):([/\\]*)/;
const SPECIAL_SCHEMES: ReadonlySet<string> = new Set([
  'http',
  'https',
  'ws',
  'wss',
  'ftp',
  'file',
]);
const SPECIAL_AUTHORITY_END = /[/\\?#]/;
const AUTHORITY_END = /[/?#]/;
const SCHEMELESS_AUTHORITY_PREFIX = /^[/\\]{2,}/;
const BRACKETED_IPV6_HOST = /^\[[\da-f:.]+(?:%25[\w.~-]+)?\]$/i;
const PLAIN_HOST = /^[A-Za-z0-9._~%-]*$/;
const NAME_AND_PORT = /^[A-Za-z0-9._~%-]*:\d+$/;

function urlStandardInput(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end -= 1;
  let input = '';
  for (const character of value.slice(start, end)) {
    if (character !== '\t' && character !== '\n' && character !== '\r') {
      input += character;
    }
  }
  return input;
}

function authorityPrefix(
  value: string,
): { prefix: string; endsAuthority: RegExp } | undefined {
  const match = SCHEME_PREFIX.exec(value);
  if (!match) {
    const schemeless = SCHEMELESS_AUTHORITY_PREFIX.exec(value);
    return schemeless
      ? { prefix: schemeless[0], endsAuthority: AUTHORITY_END }
      : undefined;
  }
  const [prefix, name = '', separators = ''] = match;
  const special = SPECIAL_SCHEMES.has(name.toLowerCase());
  if (separators.length < 2 && !special) return undefined;
  return {
    prefix,
    endsAuthority: special ? SPECIAL_AUTHORITY_END : AUTHORITY_END,
  };
}

function isSafeQueryPair(pair: string): boolean {
  const separator = pair.indexOf('=');
  const name = separator === -1 ? pair : pair.slice(0, separator);
  try {
    return CONTROLLER_SAFE_QUERY_PARAMS.has(
      decodeURIComponent(name.replace(/\+/g, ' ')),
    );
  } catch {
    return false;
  }
}

function isCutShortUserinfo(authority: string): boolean {
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  if (BRACKETED_IPV6_HOST.test(host)) return false;
  const colon = host.lastIndexOf(':');
  if (colon === -1) return false;
  const name = host.slice(0, colon);
  return !(
    /^\d*$/.test(host.slice(colon + 1)) &&
    (PLAIN_HOST.test(name) || BRACKETED_IPV6_HOST.test(name))
  );
}

interface UrlParts {
  readonly prefix: string;
  readonly userinfo: string;
  readonly hostAndPath: string;
  readonly query: string;
  readonly fragment: string;
  readonly cutShort: boolean;
}

function parseUrlParts(value: string): UrlParts | undefined {
  const input = urlStandardInput(value);
  const url = authorityPrefix(input);
  if (url === undefined) return undefined;
  const afterScheme = input.slice(url.prefix.length);
  const curlEnd = afterScheme.search(AUTHORITY_END);
  const curlAuthority =
    curlEnd === -1 ? afterScheme : afterScheme.slice(0, curlEnd);
  const endsAuthority =
    curlAuthority.includes('@') ||
    (curlEnd !== -1 && isCutShortUserinfo(curlAuthority))
      ? AUTHORITY_END
      : url.endsAuthority;
  const authorityEnd = afterScheme.search(endsAuthority);
  const authority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  const cutShort = authorityEnd !== -1 && isCutShortUserinfo(authority);
  const standardEnd = afterScheme.search(url.endsAuthority);
  const standardCutShort =
    standardEnd !== -1 &&
    (isCutShortUserinfo(afterScheme.slice(0, standardEnd)) ||
      (afterScheme[standardEnd] === '\\' &&
        curlAuthority.slice(standardEnd).includes('@')));
  const nameOrPassword =
    authorityEnd !== -1 &&
    NAME_AND_PORT.test(authority.slice(authority.lastIndexOf('@') + 1)) &&
    afterScheme.slice(authorityEnd).includes('@');
  const userinfoEnd = cutShort
    ? afterScheme.indexOf('@', authorityEnd)
    : authority.lastIndexOf('@');
  const afterUserinfo = afterScheme.slice(userinfoEnd + 1);
  const hostEnd = afterUserinfo.search(endsAuthority);
  const remainder = cutShort
    ? afterUserinfo.slice(
        afterUserinfo
          .slice(0, hostEnd === -1 ? undefined : hostEnd)
          .lastIndexOf('@') + 1,
      )
    : afterUserinfo;
  const fragmentAt = remainder.indexOf('#');
  const beforeFragment =
    fragmentAt === -1 ? remainder : remainder.slice(0, fragmentAt);
  const queryAt = beforeFragment.indexOf('?');
  return {
    prefix: url.prefix,
    userinfo: afterScheme
      .slice(0, afterScheme.length - remainder.length)
      .replace(/@$/, ''),
    hostAndPath:
      queryAt === -1 ? beforeFragment : beforeFragment.slice(0, queryAt),
    query: queryAt === -1 ? '' : beforeFragment.slice(queryAt + 1),
    fragment: fragmentAt === -1 ? '' : remainder.slice(fragmentAt + 1),
    cutShort: cutShort || standardCutShort || nameOrPassword,
  };
}

function controllerCredentialFreeUrl(value: string): string {
  const parts = parseUrlParts(value);
  if (parts === undefined) return value;
  if (
    parts.cutShort &&
    [parts.hostAndPath, parts.query, parts.fragment].some((part) =>
      part.includes('@'),
    )
  ) {
    return '';
  }
  const kept = parts.query
    .split('&')
    .filter((pair) => pair !== '' && isSafeQueryPair(pair));
  return `${parts.prefix}${parts.hostAndPath}${kept.length > 0 ? `?${kept.join('&')}` : ''}`;
}

function hasControllerCredentialParts(value: string): boolean {
  const parts = parseUrlParts(value);
  if (parts === undefined) return false;
  if (parts.userinfo !== '') return true;
  if (parts.fragment !== '') return true;
  return parts.query
    .split('&')
    .some((pair) => pair !== '' && !isSafeQueryPair(pair));
}

export const CONTROLLER_SERVER_URL_CHANGED =
  "Couldn't save this server. Its saved URLs hold a credential, so change them on the computer you're controlling.";

function mergeOneControllerUrl(
  sent: string | undefined,
  stored: string | undefined,
): string | undefined {
  if (stored === undefined) return sent;
  if (sent === undefined) {
    return controllerCredentialFreeUrl(stored) === '' ? stored : undefined;
  }
  const free = controllerCredentialFreeUrl(stored);
  if (sent === free) return free === stored ? sent : stored;
  if (free !== stored && !hasControllerCredentialParts(sent)) {
    throw new McpStoredSecretError(
      'stored_secret_destination_changed',
      CONTROLLER_SERVER_URL_CHANGED,
    );
  }
  return sent;
}

export function mergeMcpControllerServerUrls(
  next: McpServerDataView,
  current: McpServerData | undefined,
): McpServerDataView {
  const { definition } = next;
  const stored = current?.definition;
  const url = mergeOneControllerUrl(definition.url, stored?.url);
  const oauth =
    definition.oauth === undefined
      ? undefined
      : ((): McpOAuthConfigData<McpSecretValueInput> => {
          const authorizationUrl = mergeOneControllerUrl(
            definition.oauth.authorizationUrl,
            stored?.oauth?.authorizationUrl,
          );
          const tokenUrl = mergeOneControllerUrl(
            definition.oauth.tokenUrl,
            stored?.oauth?.tokenUrl,
          );
          return {
            ...definition.oauth,
            ...(authorizationUrl !== undefined ? { authorizationUrl } : {}),
            ...(tokenUrl !== undefined ? { tokenUrl } : {}),
          };
        })();
  return {
    ...next,
    definition: {
      ...definition,
      ...(url !== undefined ? { url } : {}),
      ...(oauth !== undefined ? { oauth } : {}),
    },
  };
}
