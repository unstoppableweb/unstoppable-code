import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type {
  InspectMcpRemovalResult,
  McpRemovalSourceIdentity,
} from '@canopy/protocol/mcp-removal';
import { mcpRemovalStatePin } from './mcp-removal-handlers';
import * as fs from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { normalizeInstalledAt } from '@canopy/protocol/installed-items';
import { readMcpDefaultHttpAuthHandler } from './mcp-server-preferences';
import type {
  McpHttpAuthHandler,
  McpOAuthConfigData,
  McpServerConfigData,
  McpServerConfigSummary,
  McpServerCuratedMetadata,
  McpServerData,
  McpServerDefinitionData,
  McpServerIndexEntry,
} from '@canopy/protocol/mcp-servers';
import type {
  CatalogMcpServerFileView,
  CatalogMcpServerIndexEntry,
  CatalogMcpServerSaveParams,
} from '@canopy/protocol/canopy-core';
import {
  mergeMcpControllerServerUrls,
  projectMcpServerFileView,
  resolveMcpServerSecretInputs,
  SAFE_MCP_SERVER_ID_RE,
  validateMcpCommandDefinition,
  validateMcpHttpDefinition,
  validateMcpOAuthDefinition,
} from './mcp-server-security';

type JsonObject = Record<string, unknown>;

export interface McpServerFileDocument {
  version: 1;
  server: McpServerData;
}

export interface McpServersIndexDocument {
  version: 1;
  servers: McpServerIndexEntry[];
}

export type McpConfigDocumentKind = 'index' | 'server';
export type McpConfigUnusableState =
  | 'malformed'
  | 'unsupported'
  | 'unreadable'
  | 'orphaned';

const REFUSAL: Readonly<Record<McpConfigUnusableState, string>> = {
  malformed: 'is damaged',
  unsupported: 'uses an unsupported version',
  unreadable: 'could not be read',
  orphaned: 'is missing while server files remain',
};

export class McpConfigStateError extends Error {
  constructor(
    readonly document: McpConfigDocumentKind,
    readonly state: McpConfigUnusableState,
    readonly detail: string,
  ) {
    super(
      `${document === 'index' ? 'The MCP server list' : 'The MCP server file'} ${REFUSAL[state]}, so it was not changed.`,
    );
    this.name = 'McpConfigStateError';
  }
}

export class McpConfigNotFoundError extends Error {
  constructor(readonly target: 'server' | 'config') {
    super(
      target === 'server'
        ? 'MCP server was not found.'
        : 'MCP configuration was not found.',
    );
    this.name = 'McpConfigNotFoundError';
  }
}

export class McpCuratedTransitionError extends Error {
  readonly code = 'curated_extensions_would_be_lost';

  constructor() {
    super(
      'This catalog change would discard saved data. Remove the device server explicitly, then add the replacement.',
    );
    this.name = 'McpCuratedTransitionError';
  }
}

export type McpRemovalRefusalCode =
  | 'server_malformed'
  | 'server_unsupported'
  | 'server_unreadable'
  | 'index_malformed'
  | 'index_unsupported'
  | 'index_unreadable'
  | 'index_missing'
  | 'identity_mismatch'
  | 'state_changed';

export class McpRemovalRefusedError extends Error {
  constructor(readonly code: McpRemovalRefusalCode) {
    super(
      "Couldn't delete this MCP server safely. Use repair to check it and remove it.",
    );
    this.name = 'McpRemovalRefusedError';
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

function isOptionalStringArray(value: unknown): value is string[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((entry) => typeof entry === 'string'))
  );
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isJsonObject(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

function isAbsentError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function isServerFileName(name: string): boolean {
  return /^server-.+\.json$/.test(name);
}

function hasDuplicate(ids: readonly string[]): boolean {
  return new Set(ids).size !== ids.length;
}

export function normalizeMcpHttpAuthHandler(
  value: unknown,
): McpHttpAuthHandler | undefined {
  if (value === undefined) return undefined;
  if (value === 'canopy' || value === 'provider' || value === 'account') {
    return value;
  }
  throw new Error(
    'HTTP auth handler must be "canopy", "provider", or "account".',
  );
}

export function getMcpHttpAuthDefault(
  definition: Pick<McpServerDefinitionData, 'httpAuthHandler'>,
  entry: Pick<McpServerIndexEntry, 'scope' | 'authHandler'> | undefined,
  globalHandler: McpHttpAuthHandler,
): McpHttpAuthHandler {
  return (
    definition.httpAuthHandler ??
    entry?.authHandler ??
    (entry?.scope === 'account' ? 'account' : globalHandler)
  );
}

export function normalizeMcpCuratedMetadata(
  definition: Pick<McpServerDefinitionData, 'type'> & { curated?: unknown },
): McpServerCuratedMetadata | undefined {
  if (definition.curated === undefined) return undefined;
  if (definition.type !== 'http') {
    throw new Error('Curated metadata is only supported for HTTP MCP servers.');
  }
  const raw = definition.curated;
  if (!isJsonObject(raw)) {
    throw new Error('Curated MCP server metadata must be an object.');
  }
  if (typeof raw.key !== 'string' || raw.key.trim().length === 0) {
    throw new Error('Curated MCP server key is required.');
  }
  const optional = (key: string): string | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') {
      throw new Error(`Curated MCP server ${key} must be a string.`);
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
  const logoUrl = optional('logoUrl');
  const docsUrl = optional('docsUrl');
  const supportUrl = optional('supportUrl');
  const privacyPolicyUrl = optional('privacyPolicyUrl');
  const authorName = optional('authorName');
  const authorUrl = optional('authorUrl');
  if (
    raw.requiresProviderAuth !== undefined &&
    typeof raw.requiresProviderAuth !== 'boolean'
  ) {
    throw new Error(
      'Curated MCP server requiresProviderAuth must be a boolean.',
    );
  }
  return {
    key: raw.key.trim(),
    ...(logoUrl ? { logoUrl } : {}),
    ...(docsUrl ? { docsUrl } : {}),
    ...(supportUrl ? { supportUrl } : {}),
    ...(privacyPolicyUrl ? { privacyPolicyUrl } : {}),
    ...(authorName ? { authorName } : {}),
    ...(authorUrl ? { authorUrl } : {}),
    ...(typeof raw.requiresProviderAuth === 'boolean'
      ? { requiresProviderAuth: raw.requiresProviderAuth }
      : {}),
  };
}

function isMcpOAuthConfigData(value: unknown): value is McpOAuthConfigData {
  return (
    isJsonObject(value) &&
    isOptionalString(value.clientId) &&
    isOptionalString(value.clientSecret) &&
    (value.callbackPort === undefined ||
      (typeof value.callbackPort === 'number' &&
        Number.isInteger(value.callbackPort))) &&
    isOptionalBoolean(value.vendorRegisteredRedirect) &&
    isOptionalString(value.authorizationUrl) &&
    isOptionalString(value.tokenUrl) &&
    isOptionalStringArray(value.scopes) &&
    isOptionalString(value.audience) &&
    isOptionalBoolean(value.usePkce)
  );
}

function isMcpServerConfigData(value: unknown): value is McpServerConfigData {
  return (
    isJsonObject(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.enabled === 'boolean' &&
    isStringRecord(value.envVars) &&
    Array.isArray(value.extraArgs) &&
    value.extraArgs.every((entry) => typeof entry === 'string') &&
    isStringRecord(value.extraHeaders) &&
    isOptionalString(value.authToken) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string'
  );
}

function isMcpServerConfigSummary(
  value: unknown,
): value is McpServerConfigSummary {
  return (
    isJsonObject(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.enabled === 'boolean'
  );
}

function isMcpServerIndexEntry(value: unknown): value is McpServerIndexEntry {
  return (
    isJsonObject(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    (value.type === 'command' || value.type === 'http') &&
    Array.isArray(value.configs) &&
    value.configs.every(isMcpServerConfigSummary) &&
    isOptionalString(value.logoUrl) &&
    isOptionalString(value.curatedKey) &&
    typeof value.updatedAt === 'string'
  );
}

function isMcpServersIndexDocument(
  value: unknown,
): value is McpServersIndexDocument {
  return (
    isJsonObject(value) &&
    value.version === 1 &&
    Array.isArray(value.servers) &&
    value.servers.every(isMcpServerIndexEntry)
  );
}

export function normalizePersistedMcpServerFile(
  value: unknown,
  id = 'unknown',
): McpServerFileDocument {
  if (
    !isJsonObject(value) ||
    value.version !== 1 ||
    !isJsonObject(value.server)
  ) {
    throw new Error(`Invalid MCP server file for ${id}`);
  }
  const rawDef = value.server.definition;
  const rawConfigs = value.server.configs;
  if (
    !isJsonObject(rawDef) ||
    typeof rawDef.id !== 'string' ||
    typeof rawDef.name !== 'string' ||
    typeof rawDef.description !== 'string' ||
    (rawDef.type !== 'command' && rawDef.type !== 'http') ||
    !isOptionalString(rawDef.command) ||
    !isOptionalStringArray(rawDef.args) ||
    !isOptionalString(rawDef.url) ||
    (rawDef.headers !== undefined && !isStringRecord(rawDef.headers)) ||
    (rawDef.oauth !== undefined && !isMcpOAuthConfigData(rawDef.oauth)) ||
    typeof rawDef.createdAt !== 'string' ||
    typeof rawDef.updatedAt !== 'string' ||
    !Array.isArray(rawConfigs) ||
    !rawConfigs.every(isMcpServerConfigData)
  ) {
    throw new Error(`Invalid MCP server file for ${id}`);
  }
  const curated = normalizeMcpCuratedMetadata({
    type: rawDef.type,
    ...(rawDef.curated !== undefined ? { curated: rawDef.curated } : {}),
  });
  const httpAuthHandler = normalizeMcpHttpAuthHandler(rawDef.httpAuthHandler);
  if (rawDef.type !== 'http' && httpAuthHandler !== undefined) {
    throw new Error('HTTP auth handler is only supported for HTTP servers.');
  }
  const definition: McpServerDefinitionData = {
    id: rawDef.id,
    name: rawDef.name,
    description: rawDef.description,
    type: rawDef.type,
    ...(rawDef.command !== undefined ? { command: rawDef.command } : {}),
    ...(rawDef.args !== undefined ? { args: rawDef.args } : {}),
    ...(rawDef.url !== undefined ? { url: rawDef.url } : {}),
    ...(rawDef.headers !== undefined ? { headers: rawDef.headers } : {}),
    ...(rawDef.oauth !== undefined ? { oauth: rawDef.oauth } : {}),
    ...(curated !== undefined ? { curated } : {}),
    ...(httpAuthHandler !== undefined ? { httpAuthHandler } : {}),
    createdAt: rawDef.createdAt,
    updatedAt: rawDef.updatedAt,
  };
  return {
    version: 1,
    server: {
      definition,
      configs: rawConfigs,
    },
  };
}

type DocumentRead = { text: string } | { error: unknown };
type Classified<T> =
  | { kind: 'absent' }
  | { kind: 'valid'; value: T }
  | { kind: Exclude<McpConfigUnusableState, 'orphaned'>; detail: string };

interface IndexDoc {
  raw: JsonObject;
  index: McpServersIndexDocument;
}

interface ServerDoc {
  raw: JsonObject;
  file: McpServerFileDocument;
}

function parseEnvelope(read: DocumentRead): Classified<JsonObject> {
  if ('error' in read) {
    return isAbsentError(read.error)
      ? { kind: 'absent' }
      : {
          kind: 'unreadable',
          detail:
            read.error instanceof Error ? read.error.message : 'read failed',
        };
  }
  let value: unknown;
  try {
    value = JSON.parse(read.text);
  } catch {
    return { kind: 'malformed', detail: 'invalid JSON' };
  }
  if (!isJsonObject(value)) {
    return { kind: 'malformed', detail: 'not a JSON object' };
  }
  if (value.version === 1) return { kind: 'valid', value };
  return typeof value.version === 'number'
    ? { kind: 'unsupported', detail: `version ${String(value.version)}` }
    : { kind: 'malformed', detail: 'missing version' };
}

function indexEntryProblem(entry: McpServerIndexEntry): string | undefined {
  if (hasDuplicate(entry.configs.map((config) => config.id))) {
    return `duplicate config ids for ${entry.id}`;
  }
  if (
    (entry.scope !== undefined &&
      entry.scope !== 'device' &&
      entry.scope !== 'account') ||
    (entry.authHandler !== undefined &&
      entry.authHandler !== 'canopy' &&
      entry.authHandler !== 'provider' &&
      entry.authHandler !== 'account') ||
    !isOptionalString(entry.accountConnectionId) ||
    !isOptionalString(entry.urlHost) ||
    !isOptionalString(entry.urlScheme)
  ) {
    return `invalid routing fields for ${entry.id}`;
  }
  return undefined;
}

function isClassifiableIndexEntry(entry: unknown): boolean {
  const envelope: unknown = { version: 1, servers: [entry] };
  if (!isMcpServersIndexDocument(envelope)) return false;
  const [row] = envelope.servers;
  return row !== undefined && indexEntryProblem(row) === undefined;
}

function classifyIndexDocument(read: DocumentRead): Classified<IndexDoc> {
  const parsed = parseEnvelope(read);
  if (parsed.kind !== 'valid') return parsed;
  const raw = parsed.value;
  if (!isMcpServersIndexDocument(raw)) {
    return { kind: 'malformed', detail: 'invalid server entries' };
  }
  if (hasDuplicate(raw.servers.map((entry) => entry.id))) {
    return { kind: 'malformed', detail: 'duplicate server ids' };
  }
  for (const entry of raw.servers) {
    const problem = indexEntryProblem(entry);
    if (problem !== undefined) return { kind: 'malformed', detail: problem };
  }
  return { kind: 'valid', value: { raw, index: raw } };
}

function classifyServerDocument(
  read: DocumentRead,
  id: string,
): Classified<ServerDoc> {
  const parsed = parseEnvelope(read);
  if (parsed.kind !== 'valid') return parsed;
  let file: McpServerFileDocument;
  try {
    file = normalizePersistedMcpServerFile(parsed.value, id);
  } catch (error) {
    return {
      kind: 'malformed',
      detail: error instanceof Error ? error.message : 'invalid server',
    };
  }
  if (file.server.definition.id !== id) {
    return { kind: 'malformed', detail: 'identity mismatch' };
  }
  if (hasDuplicate(file.server.configs.map((config) => config.id))) {
    return { kind: 'malformed', detail: 'duplicate config ids' };
  }
  return { kind: 'valid', value: { raw: parsed.value, file } };
}

function requireMutableState<T>(
  document: McpConfigDocumentKind,
  state: Classified<T>,
): T | undefined {
  if (state.kind === 'absent') return undefined;
  if (state.kind === 'valid') return state.value;
  throw new McpConfigStateError(document, state.kind, state.detail);
}

function knownFields<T>(fields: { [K in keyof T]-?: true }): Set<string> {
  return new Set(Object.keys(fields));
}

const INDEX_FILE_FIELDS = new Set([
  'version',
  'servers',
  'accountConnectionsAvailable',
  'accountConnectionsUnavailableReason',
]);
const INDEX_ENTRY_FIELDS = knownFields<McpServerIndexEntry>({
  harnessCompatibility: true,
  harnessInstalls: true,
  accountConnection: true,
  deviceCopies: true,
  scope: true,
  authHandler: true,
  accountConnectionId: true,
  id: true,
  name: true,
  description: true,
  type: true,
  configs: true,
  logoUrl: true,
  curatedKey: true,
  urlHost: true,
  urlScheme: true,
  createdAt: true,
  updatedAt: true,
});
const CONFIG_SUMMARY_FIELDS = knownFields<McpServerConfigSummary>({
  id: true,
  name: true,
  enabled: true,
});
const SERVER_FILE_FIELDS = knownFields<McpServerFileDocument>({
  version: true,
  server: true,
});
const SERVER_FIELDS = knownFields<McpServerData>({
  definition: true,
  configs: true,
});
const DEFINITION_FIELDS = knownFields<McpServerDefinitionData>({
  id: true,
  name: true,
  description: true,
  type: true,
  command: true,
  args: true,
  url: true,
  headers: true,
  oauth: true,
  curated: true,
  httpAuthHandler: true,
  createdAt: true,
  updatedAt: true,
});
const OAUTH_FIELDS = knownFields<McpOAuthConfigData>({
  clientId: true,
  clientSecret: true,
  callbackPort: true,
  vendorRegisteredRedirect: true,
  authorizationUrl: true,
  tokenUrl: true,
  scopes: true,
  audience: true,
  usePkce: true,
});
const CURATED_FIELDS = knownFields<McpServerCuratedMetadata>({
  key: true,
  logoUrl: true,
  docsUrl: true,
  supportUrl: true,
  privacyPolicyUrl: true,
  authorName: true,
  authorUrl: true,
  requiresProviderAuth: true,
});
const CONFIG_FIELDS = knownFields<McpServerConfigData>({
  id: true,
  name: true,
  description: true,
  enabled: true,
  envVars: true,
  extraArgs: true,
  extraHeaders: true,
  authToken: true,
  createdAt: true,
  updatedAt: true,
});

function extensions(value: unknown, known: ReadonlySet<string>): JsonObject {
  if (!isJsonObject(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !known.has(key)),
  );
}

function objectsById(value: unknown): Map<unknown, JsonObject> {
  const rows = Array.isArray(value) ? value.filter(isJsonObject) : [];
  return new Map(rows.map((row) => [row.id, row]));
}

function child(value: unknown, key: string): unknown {
  return isJsonObject(value) ? value[key] : undefined;
}

function overlayServerDocument(
  current: JsonObject | undefined,
  server: McpServerData,
): JsonObject {
  const rawServer = child(current, 'server');
  const rawDefinition = child(rawServer, 'definition');
  const rawCurated = child(rawDefinition, 'curated');
  const rawConfigs = objectsById(child(rawServer, 'configs'));
  const { curated, oauth } = server.definition;
  const previousCurated = normalizeMcpCuratedMetadata({
    type: 'http',
    ...(rawCurated === undefined ? {} : { curated: rawCurated }),
  });
  const nextCurated = normalizeMcpCuratedMetadata(server.definition);
  const retainedCurated = previousCurated?.key === nextCurated?.key;
  const curatedExtensions = extensions(rawCurated, CURATED_FIELDS);
  if (!retainedCurated && Object.keys(curatedExtensions).length > 0) {
    throw new McpCuratedTransitionError();
  }
  const definition = {
    ...extensions(rawDefinition, DEFINITION_FIELDS),
    ...server.definition,
    ...(oauth
      ? {
          oauth: {
            ...extensions(child(rawDefinition, 'oauth'), OAUTH_FIELDS),
            ...oauth,
          },
        }
      : {}),
    ...(curated
      ? {
          curated: {
            ...(retainedCurated ? curatedExtensions : {}),
            ...curated,
          },
        }
      : {}),
  };
  const configs = server.configs.map((config) => ({
    ...extensions(rawConfigs.get(config.id), CONFIG_FIELDS),
    ...config,
  }));
  return {
    ...extensions(current, SERVER_FILE_FIELDS),
    version: 1,
    server: {
      ...extensions(rawServer, SERVER_FIELDS),
      definition,
      configs,
    },
  };
}

function indexEnvelope(
  current: JsonObject | undefined,
  servers: unknown[],
): JsonObject {
  return { ...extensions(current, INDEX_FILE_FIELDS), version: 1, servers };
}

function overlayIndexEntry(
  current: IndexDoc | undefined,
  entry: McpServerIndexEntry,
): JsonObject {
  const servers: unknown[] = current ? [...current.index.servers] : [];
  const position = servers.findIndex((row) => child(row, 'id') === entry.id);
  const previous = position < 0 ? undefined : servers[position];
  const previousConfigs = objectsById(child(previous, 'configs'));
  const next = {
    ...extensions(previous, INDEX_ENTRY_FIELDS),
    ...entry,
    configs: entry.configs.map((config) => ({
      ...extensions(previousConfigs.get(config.id), CONFIG_SUMMARY_FIELDS),
      ...config,
    })),
  };
  if (position < 0) servers.push(next);
  else servers[position] = next;
  return indexEnvelope(current?.raw, servers);
}

function serializeServerOutput(
  value: JsonObject,
  id: string,
): { text: string; file: McpServerFileDocument } {
  const text = JSON.stringify(value, null, 2);
  const state = classifyServerDocument({ text }, id);
  if (state.kind !== 'valid') {
    throw new Error(
      `Invalid MCP server: ${state.kind === 'absent' ? 'empty' : state.detail}`,
    );
  }
  return { text, file: state.value.file };
}

function serializeIndexOutput(value: JsonObject): string {
  const text = JSON.stringify(value, null, 2);
  const state = classifyIndexDocument({ text });
  if (state.kind !== 'valid') {
    throw new Error(
      `Invalid MCP server index: ${state.kind === 'absent' ? 'empty' : state.detail}`,
    );
  }
  return text;
}

function urlIndexFields(url: string | undefined): {
  urlHost?: string;
  urlScheme?: string;
} {
  if (!url) return {};
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {};
  }
  if (!parsed.hostname) return {};
  return {
    urlHost: parsed.hostname,
    urlScheme: parsed.protocol.replace(/:$/, ''),
  };
}

function lacksUrlIndexFields(entry: McpServerIndexEntry): boolean {
  return (
    entry.type === 'http' &&
    (entry.urlHost === undefined || entry.urlScheme === undefined)
  );
}

function toIndexEntry(
  server: McpServerData,
  effectiveHttpAuthHandler: McpHttpAuthHandler,
): McpServerIndexEntry {
  const configs: McpServerConfigSummary[] = server.configs.map((c) => ({
    id: c.id,
    name: c.name,
    enabled: c.enabled,
  }));
  const urlFields =
    server.definition.type === 'http'
      ? urlIndexFields(server.definition.url)
      : {};
  const createdAt = normalizeInstalledAt(server.definition.createdAt);
  return {
    id: server.definition.id,
    name: server.definition.name,
    description: server.definition.description,
    type: server.definition.type,
    configs,
    ...(server.definition.curated?.logoUrl
      ? { logoUrl: server.definition.curated.logoUrl }
      : {}),
    ...(server.definition.curated?.key
      ? { curatedKey: server.definition.curated.key }
      : {}),
    ...urlFields,
    ...(server.definition.type === 'http' &&
    effectiveHttpAuthHandler === 'account'
      ? { scope: 'account' as const, authHandler: 'account' as const }
      : {}),
    ...(createdAt ? { createdAt } : {}),
    updatedAt: server.definition.updatedAt,
  };
}

function withNormalizedCreatedAt(
  index: McpServersIndexDocument,
): McpServersIndexDocument {
  const servers = index.servers.map((entry): McpServerIndexEntry => {
    const row: unknown = entry;
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      return entry;
    }
    if (entry.createdAt === undefined) return entry;
    const createdAt = normalizeInstalledAt(entry.createdAt);
    if (createdAt === entry.createdAt) return entry;
    const next: McpServerIndexEntry = { ...entry };
    delete next.createdAt;
    return createdAt ? { ...next, createdAt } : next;
  });
  return { ...index, servers };
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

function toProtocolIndexEntry(
  entry: McpServerIndexEntry,
): CatalogMcpServerIndexEntry {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description.slice(0, 16_384),
    type: entry.type,
    configs: entry.configs.map((c) => ({
      id: c.id,
      name: c.name,
      enabled: c.enabled,
    })),
    ...(entry.logoUrl !== undefined ? { logoUrl: entry.logoUrl } : {}),
    ...(entry.curatedKey !== undefined ? { curatedKey: entry.curatedKey } : {}),
    ...(entry.urlHost !== undefined ? { urlHost: entry.urlHost } : {}),
    ...(entry.urlScheme !== undefined ? { urlScheme: entry.urlScheme } : {}),
    ...(entry.scope !== undefined ? { scope: entry.scope } : {}),
    ...(entry.authHandler !== undefined
      ? { authHandler: entry.authHandler }
      : {}),
    ...(entry.accountConnectionId !== undefined
      ? { accountConnectionId: entry.accountConnectionId }
      : {}),
    ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
    updatedAt: entry.updatedAt,
  };
}

export type McpProcessFileLock = <T>(
  paths: readonly string[],
  work: () => Promise<T>,
) => Promise<T>;

const RENAME_RETRY_DELAYS_MS = [50, 100, 150, 200, 250] as const;
const RETRIED_RENAME_CODES: readonly string[] = ['EPERM', 'EACCES', 'EBUSY'];

async function renameWithRetry(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(source, target);
      return;
    } catch (error) {
      // Not instanceof Error: fs errors come from another realm under Jest.
      const code: unknown =
        error !== null && typeof error === 'object'
          ? Reflect.get(error, 'code')
          : undefined;
      const wait = RENAME_RETRY_DELAYS_MS[attempt];
      if (wait === undefined || !RETRIED_RENAME_CODES.includes(String(code))) {
        throw error;
      }
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, wait));
    }
  }
}

export interface McpServerDiskRepositoryOptions {
  readonly withProcessFileLock?: McpProcessFileLock;
  readonly rename?: (source: string, target: string) => Promise<void>;
}

export class McpServerDiskRepository {
  private readonly serverMutations = new Map<string, Promise<unknown>>();
  private diskMutation: Promise<unknown> = Promise.resolve();
  private readonly dir: string;
  private readonly indexPath: string;
  private readonly curatedCatalogPath: string;
  private readonly withProcessFileLock: McpProcessFileLock | undefined;
  private readonly rename: (source: string, target: string) => Promise<void>;

  constructor(
    readonly dataRoot: string,
    options?: McpServerDiskRepositoryOptions,
  ) {
    this.dir = resolve(dataRoot, 'mcp-servers');
    this.indexPath = join(this.dir, 'index.json');
    this.curatedCatalogPath = join(this.dir, 'curated-catalog.json');
    this.withProcessFileLock = options?.withProcessFileLock;
    this.rename = options?.rename ?? renameWithRetry;
  }

  serverPath(id: string): string {
    if (!id || !SAFE_MCP_SERVER_ID_RE.test(id) || id.length > 256) {
      throw new Error(`Invalid MCP server id: ${id}`);
    }
    const target = resolve(this.dir, `server-${id}.json`);
    if (dirname(target) !== this.dir) {
      throw new Error(`Invalid MCP server id: ${id}`);
    }
    return target;
  }

  toolsCachePath(): string {
    return join(this.dir, 'tools-cache.json');
  }

  withServerMutation<T>(id: string, mutation: () => Promise<T>): Promise<T> {
    const previous = this.serverMutations.get(id) ?? Promise.resolve();
    const next = previous.then(mutation, mutation);
    const settled = next.catch((): void => undefined);
    this.serverMutations.set(id, settled);
    void settled.then((): void => {
      if (this.serverMutations.get(id) === settled) {
        this.serverMutations.delete(id);
      }
    });
    return next;
  }

  private withDiskMutation<T>(mutation: () => Promise<T>): Promise<T> {
    const run = (): Promise<T> =>
      this.withProcessFileLock
        ? this.withProcessFileLock([this.indexPath], mutation)
        : mutation();
    const next = this.diskMutation.then(run, run);
    this.diskMutation = next.catch((): void => undefined);
    return next;
  }

  private async readDoc(path: string): Promise<DocumentRead> {
    try {
      return { text: await fs.readFile(path, 'utf8') };
    } catch (error) {
      return { error };
    }
  }

  // Inspection cannot use the presentation fallback or URL backfill. Open
  // only the leaf we classified, including on hosts without O_NOFOLLOW.
  private async readInspectionDocument(path: string): Promise<DocumentRead> {
    try {
      const before = await fs.lstat(path, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n)
        throw new McpRemovalRefusedError('state_changed');
      const file = await fs.open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const actual = await file.stat({ bigint: true });
        if (
          !actual.isFile() ||
          actual.nlink !== 1n ||
          actual.dev !== before.dev ||
          actual.ino !== before.ino
        )
          throw new McpRemovalRefusedError('state_changed');
        return { text: await file.readFile('utf8') };
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error instanceof McpRemovalRefusedError) throw error;
      return { error };
    }
  }

  async inspectRemovalDocuments(
    id: string,
    source: McpRemovalSourceIdentity | null | 'unexpected',
  ): Promise<
    Omit<InspectMcpRemovalResult, 'recoveries'> & { statePin?: string }
  > {
    const inspectedState = randomUUID();
    const indexDoc = await this.readInspectionDocument(this.indexPath);
    const index = classifyIndexDocument(indexDoc).kind;
    const common = { serverId: id, index, inspectedState };
    if (source === 'unexpected')
      return { ...common, target: 'unexpected', scope: 'unavailable' };
    const serverDoc = await this.readInspectionDocument(this.serverPath(id));
    const target = classifyServerDocument(serverDoc, id).kind;
    if ((target === 'absent') !== (source === null))
      throw new McpRemovalRefusedError('state_changed');
    return {
      ...common,
      target,
      scope: 'preserve-evidence',
      statePin: mcpRemovalStatePin(
        inspectedState,
        id,
        source,
        'text' in serverDoc ? serverDoc.text : null,
        'text' in indexDoc ? indexDoc.text : null,
        index,
      ),
    };
  }

  private async writeTextAtomic(path: string, text: string): Promise<void> {
    await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = join(
      dirname(path),
      `.${basename(path)}.${String(process.pid)}.${randomUUID()}.tmp`,
    );
    try {
      await fs.writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 });
      await this.rename(temporary, path);
    } catch (error) {
      await fs.unlink(temporary).catch((): void => undefined);
      throw error;
    }
  }

  private async definitionNames(): Promise<string[]> {
    try {
      return await fs.readdir(this.dir);
    } catch (error) {
      if (isAbsentError(error)) return [];
      throw new McpRemovalRefusedError('index_unreadable');
    }
  }

  readDefaultHttpAuthHandler(): Promise<McpHttpAuthHandler> {
    return readMcpDefaultHttpAuthHandler(this.dataRoot);
  }

  private async curatedRequiresProviderAuth(
    curatedKey: string,
  ): Promise<boolean | undefined> {
    try {
      const raw: unknown = JSON.parse(
        await fs.readFile(this.curatedCatalogPath, 'utf8'),
      );
      const servers =
        isJsonObject(raw) && Array.isArray(raw.servers) ? raw.servers : [];
      const match = servers.find(
        (entry): entry is JsonObject =>
          isJsonObject(entry) && entry.key === curatedKey,
      );
      if (!match) return undefined;
      const fields = Array.isArray(match.requiredConfigFields)
        ? match.requiredConfigFields
        : [];
      return fields.some(
        (field) => isJsonObject(field) && field.kind === 'oauth-client-secret',
      );
    } catch {
      return undefined;
    }
  }

  async readIndexRaw(): Promise<McpServersIndexDocument> {
    try {
      const parsed: unknown = JSON.parse(
        await fs.readFile(this.indexPath, 'utf8'),
      );
      if (
        isJsonObject(parsed) &&
        parsed.version === 1 &&
        Array.isArray(parsed.servers)
      ) {
        return {
          version: 1,
          servers: parsed.servers.filter(isMcpServerIndexEntry),
        };
      }
      return { version: 1, servers: [] };
    } catch {
      return { version: 1, servers: [] };
    }
  }

  async readAccountIndexEntry(
    serverId: string,
  ): Promise<
    | Pick<McpServerIndexEntry, 'scope' | 'authHandler' | 'accountConnectionId'>
    | undefined
  > {
    const index = await this.readIndexRaw();
    const entry = index.servers.find((row) => row.id === serverId);
    if (!entry) return undefined;
    return {
      ...(entry.scope !== undefined ? { scope: entry.scope } : {}),
      ...(entry.authHandler !== undefined
        ? { authHandler: entry.authHandler }
        : {}),
      ...(entry.accountConnectionId !== undefined
        ? { accountConnectionId: entry.accountConnectionId }
        : {}),
    };
  }

  async readServerRaw(id: string): Promise<McpServerFileDocument> {
    const filePath = this.serverPath(id);
    let text: string;
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if (isAbsentError(error)) throw new McpConfigNotFoundError('server');
      throw error;
    }
    const parsed: unknown = JSON.parse(text);
    return normalizePersistedMcpServerFile(parsed, id);
  }

  /**
   * Strict current server state, read under the disk lock: `undefined` only
   * when the file is absent; a malformed file, another server's identity or
   * duplicate configuration ids throw `McpConfigStateError`.
   */
  readServerForMutation(
    id: string,
  ): Promise<McpServerFileDocument | undefined> {
    return this.withDiskMutation(
      async () =>
        requireMutableState(
          'server',
          classifyServerDocument(await this.readDoc(this.serverPath(id)), id),
        )?.file,
    );
  }

  async loadServerView(id: string): Promise<CatalogMcpServerFileView> {
    return projectMcpServerFileView(await this.readServerRaw(id));
  }

  private async projectPresentDefinitions(
    index: McpServersIndexDocument,
  ): Promise<McpServersIndexDocument> {
    if (index.servers.length === 0) return index;
    let names: Set<string>;
    try {
      names = new Set(
        (await this.definitionNames()).map((name) => name.toLowerCase()),
      );
    } catch {
      return index;
    }
    return {
      ...index,
      servers: index.servers.filter(
        (entry): boolean =>
          !isClassifiableIndexEntry(entry) ||
          !/^[a-f0-9-]{1,256}$/.test(entry.id) ||
          names.has(basename(this.serverPath(entry.id)).toLowerCase()),
      ),
    };
  }

  async loadIndexWithUrlBackfill(): Promise<{
    version: 1;
    servers: CatalogMcpServerIndexEntry[];
    backfilled: boolean;
  }> {
    let index: McpServersIndexDocument;
    let changed = false;
    try {
      const result = await this.withDiskMutation(async () => {
        const current = requireMutableState(
          'index',
          classifyIndexDocument(await this.readDoc(this.indexPath)),
        );
        if (!current) {
          return {
            index: { version: 1 as const, servers: [] },
            changed: false,
          };
        }
        let didChange = false;
        const servers = await Promise.all(
          current.index.servers.map(
            async (entry): Promise<McpServerIndexEntry> => {
              if (!lacksUrlIndexFields(entry)) return entry;
              const def = classifyServerDocument(
                await this.readDoc(this.serverPath(entry.id)),
                entry.id,
              );
              if (def.kind !== 'valid') return entry;
              const fields =
                def.value.file.server.definition.type === 'http'
                  ? urlIndexFields(def.value.file.server.definition.url)
                  : {};
              if (fields.urlHost === undefined) return entry;
              didChange = true;
              return { ...entry, ...fields };
            },
          ),
        );
        if (didChange) {
          await this.writeTextAtomic(
            this.indexPath,
            serializeIndexOutput(indexEnvelope(current.raw, servers)),
          );
        }
        return {
          index: await this.projectPresentDefinitions({
            ...current.index,
            servers,
          }),
          changed: didChange,
        };
      });
      index = withNormalizedCreatedAt(result.index);
      changed = result.changed;
    } catch (error) {
      if (!(error instanceof McpConfigStateError)) throw error;
      const fallback = await this.withDiskMutation(async () =>
        this.projectPresentDefinitions(await this.readIndexRaw()),
      );
      index = withNormalizedCreatedAt(fallback);
      changed = false;
    }
    return {
      version: 1,
      servers: index.servers.map(toProtocolIndexEntry),
      backfilled: changed,
    };
  }

  private async readMutableIndex(id: string): Promise<IndexDoc | undefined> {
    const current = requireMutableState(
      'index',
      classifyIndexDocument(await this.readDoc(this.indexPath)),
    );
    if (current) return current;
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch (error) {
      if (isAbsentError(error)) return undefined;
      throw new McpConfigStateError(
        'index',
        'unreadable',
        error instanceof Error ? error.message : 'directory read failed',
      );
    }
    const target = basename(this.serverPath(id));
    if (names.some((name) => name !== target && isServerFileName(name))) {
      throw new McpConfigStateError('index', 'orphaned', 'server files remain');
    }
    return undefined;
  }

  async saveServer(
    params: CatalogMcpServerSaveParams,
    signal?: AbortSignal,
  ): Promise<CatalogMcpServerFileView> {
    if (signal?.aborted) throw new Error('Operation cancelled');
    const id = params.definition.id || randomUUID();
    if (!SAFE_MCP_SERVER_ID_RE.test(id)) {
      throw new Error(`Invalid MCP server id: ${id}`);
    }
    const sender = params.sender ?? 'local';
    const definitionWithId = { ...params.definition, id };

    const saved = await this.withServerMutation(id, async () => {
      if (signal?.aborted) throw new Error('Operation cancelled');
      const currentDoc = params.definition.id
        ? await this.withDiskMutation(
            async () =>
              requireMutableState(
                'server',
                classifyServerDocument(
                  await this.readDoc(this.serverPath(id)),
                  id,
                ),
              )?.file,
          )
        : undefined;
      const sent = {
        definition: definitionWithId,
        configs: params.configs,
      };
      const resolved = resolveMcpServerSecretInputs(
        id,
        sender === 'controller'
          ? mergeMcpControllerServerUrls(sent, currentDoc?.server)
          : sent,
        currentDoc?.server,
      );

      const now = new Date().toISOString();
      const resolvedDefinition: McpServerDefinitionData = {
        ...resolved.definition,
        id,
        createdAt: now,
        updatedAt: now,
      };
      resolvedDefinition.curated =
        normalizeMcpCuratedMetadata(resolvedDefinition);
      const requestedHttpAuthHandler = normalizeMcpHttpAuthHandler(
        resolved.definition.httpAuthHandler,
      );
      const persistedProviderRequirement =
        resolvedDefinition.curated?.requiresProviderAuth;
      let curatedRequiresProvider = persistedProviderRequirement === true;
      if (
        resolvedDefinition.curated &&
        persistedProviderRequirement === undefined
      ) {
        const fromCatalog = await this.curatedRequiresProviderAuth(
          resolvedDefinition.curated.key,
        );
        if (fromCatalog !== undefined) {
          curatedRequiresProvider = fromCatalog;
          resolvedDefinition.curated.requiresProviderAuth = fromCatalog;
        }
      }
      if (
        curatedRequiresProvider &&
        requestedHttpAuthHandler !== 'provider' &&
        requestedHttpAuthHandler !== 'account'
      ) {
        throw new Error(
          'This curated MCP server requires provider-managed OAuth.',
        );
      }

      const defaultHandler = await this.readDefaultHttpAuthHandler();

      if (signal?.aborted) throw new Error('Operation cancelled');
      return this.withDiskMutation(async () => {
        if (signal?.aborted) throw new Error('Operation cancelled');
        const indexDoc = await this.readMutableIndex(id);
        const current = requireMutableState(
          'server',
          classifyServerDocument(await this.readDoc(this.serverPath(id)), id),
        );
        const index = indexDoc?.index ?? { version: 1 as const, servers: [] };
        const stored = current?.file.server;

        resolvedDefinition.createdAt = stored
          ? stored.definition.createdAt
          : now;
        const isCreate = !index.servers.some((entry) => entry.id === id);
        const httpAuthHandler =
          requestedHttpAuthHandler ??
          (isCreate && resolvedDefinition.curated ? 'canopy' : undefined);
        if (
          resolvedDefinition.type !== 'http' &&
          httpAuthHandler !== undefined
        ) {
          throw new Error(
            'HTTP auth handler is only supported for HTTP servers.',
          );
        }
        resolvedDefinition.httpAuthHandler = httpAuthHandler;

        if (!resolvedDefinition.name || !resolvedDefinition.name.trim()) {
          throw new Error('Server name is required');
        }
        if (!Array.isArray(resolved.configs)) {
          throw new Error('Invalid server: configs must be an array');
        }
        for (const c of resolved.configs) {
          if (!c.id || !c.name) {
            throw new Error('Each config must have an id and name');
          }
        }
        if (resolvedDefinition.type === 'command') {
          validateMcpCommandDefinition(resolvedDefinition, resolved.configs);
        } else if (resolvedDefinition.type === 'http') {
          validateMcpHttpDefinition(resolvedDefinition);
        }
        validateMcpOAuthDefinition(resolvedDefinition);

        const resolvedServer: McpServerData = {
          definition: resolvedDefinition,
          configs: resolved.configs,
        };
        const existingIndex = index.servers.findIndex((s) => s.id === id);
        const previousEntry =
          params.accountRouting === 'clear'
            ? undefined
            : index.servers[existingIndex];
        const effectiveHttpAuthHandler = getMcpHttpAuthDefault(
          resolvedDefinition,
          previousEntry,
          defaultHandler,
        );
        const accountConnectionId =
          params.accountConnectionId ?? previousEntry?.accountConnectionId;
        const entry: McpServerIndexEntry = {
          ...(previousEntry
            ? {
                scope: previousEntry.scope,
                authHandler: previousEntry.authHandler,
                accountConnectionId: previousEntry.accountConnectionId,
              }
            : {}),
          ...toIndexEntry(resolvedServer, effectiveHttpAuthHandler),
          ...(resolvedDefinition.type === 'http' &&
          effectiveHttpAuthHandler === 'account' &&
          accountConnectionId !== undefined
            ? { accountConnectionId }
            : {}),
        };

        const output = serializeServerOutput(
          overlayServerDocument(current?.raw, resolvedServer),
          id,
        );
        const indexText = serializeIndexOutput(
          overlayIndexEntry(indexDoc, entry),
        );
        await this.writeTextAtomic(this.serverPath(id), output.text);
        await this.writeTextAtomic(this.indexPath, indexText);
        return output.file;
      });
    });

    return projectMcpServerFileView(saved);
  }

  async deleteServer(id: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error('Operation cancelled');
    if (!id || !SAFE_MCP_SERVER_ID_RE.test(id) || id.length > 256) {
      throw new Error(`Invalid MCP server id: ${id}`);
    }
    const targetPath = this.serverPath(id);
    await this.withServerMutation(id, async () => {
      if (signal?.aborted) throw new Error('Operation cancelled');
      await this.withDiskMutation(async () => {
        if (signal?.aborted) throw new Error('Operation cancelled');
        const serverDoc = await this.readDoc(targetPath);
        const indexDoc = await this.readDoc(this.indexPath);
        const server = classifyServerDocument(serverDoc, id);
        const index = classifyIndexDocument(indexDoc);
        if (server.kind !== 'absent' && server.kind !== 'valid') {
          throw new McpRemovalRefusedError(`server_${server.kind}`);
        }
        if (index.kind !== 'absent' && index.kind !== 'valid') {
          throw new McpRemovalRefusedError(`index_${index.kind}`);
        }
        if (index.kind === 'absent') {
          if (
            server.kind !== 'absent' ||
            (await this.definitionNames()).some(isServerFileName)
          ) {
            throw new McpRemovalRefusedError('index_missing');
          }
          return;
        }
        const entry = index.value.index.servers.find((row) => row.id === id);
        const configIds = entry?.configs.map((c) => c.id) ?? [];
        if (configIds.some((cid) => !/^[a-f0-9-]{1,256}$/.test(cid))) {
          throw new McpRemovalRefusedError('identity_mismatch');
        }
        if (
          server.kind === 'valid' &&
          (!entry ||
            !sameIds(
              configIds,
              server.value.file.server.configs.map((c) => c.id),
            ))
        ) {
          throw new McpRemovalRefusedError('identity_mismatch');
        }
        const beforeDigest =
          'text' in serverDoc
            ? createHash('sha256').update(serverDoc.text).digest('hex')
            : null;
        const latestServerDoc = await this.readDoc(targetPath);
        const afterDigest =
          'text' in latestServerDoc
            ? createHash('sha256').update(latestServerDoc.text).digest('hex')
            : null;
        if (beforeDigest !== afterDigest) {
          throw new McpRemovalRefusedError('state_changed');
        }
        try {
          await fs.unlink(targetPath);
        } catch (error) {
          if (!isAbsentError(error)) throw error;
        }
        const filteredIndexText = serializeIndexOutput({
          ...index.value.raw,
          servers: index.value.index.servers.filter((row) => row.id !== id),
        });
        await this.writeTextAtomic(this.indexPath, filteredIndexText);
      });
    });
  }
}
