import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { InspectMcpRemovalResult } from '@canopy/protocol/mcp-removal';
import { mcpRemovalStatePin } from './mcp-removal-handlers';
import {
  McpConfigRemovalEvidence,
  McpRemovalEvidenceError,
  mcpRemovalLeafIdentity,
  sameMcpRemovalLeaf as sameLeaf,
  type McpRemovalEvidenceHost,
  type McpRemovalLeafIdentity,
  type McpRemovalReceipt,
} from './mcp-removal-evidence';
import * as fs from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { normalizeInstalledAt } from '@canopy/protocol/installed-items';
import { CanopyOperationError } from '../../runtime/errors';
import {
  ExecutionSecretSourceUnavailableError,
  MCP_SERVER_SECRETS_UNAVAILABLE_REPAIR,
} from '../execution-secrets/errors';
import { realPathOrMissing } from '../path-safety';
import { readMcpDefaultHttpAuthHandler } from './mcp-server-preferences';
import { mcpServerFileRevision } from './mcp-transport-digest';
import {
  hasMcpServerVaultSlots,
  isMcpServerVaultSlot,
  MCP_SERVER_VAULT_GENERATION_KEY,
  MCP_SERVER_VAULT_SLOTS_KEY,
  NO_MCP_SERVER_VAULT_SLOTS,
  readMcpServerVaultGeneration,
  readMcpServerVaultSlots,
  type McpHttpAuthHandler,
  type McpOAuthConfigData,
  type McpServerConfigData,
  type McpServerConfigSummary,
  type McpServerCuratedMetadata,
  type McpServerData,
  type McpServerDefinitionData,
  type McpServerIndexEntry,
  type McpServerScope,
  type McpServerVaultGeneration,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import type {
  CatalogMcpServerDeletePrecondition,
  CatalogMcpServerFileView,
  CatalogMcpServerIndexEntry,
  CatalogMcpServerIndexRoutingRow,
  CatalogMcpServerIndexState,
  CatalogMcpServerSaveParams,
} from '@canopy/protocol/canopy-core';
import {
  mapMcpServerStoredSecretValues,
  mcpServerFileKeptSlots,
  mcpServerHasUnfilledVaultSlot,
  mcpServerStoredSecretSlots,
  mcpServerStoredSecretSlotsLazy,
  mergeMcpControllerServerUrls,
  projectMcpServerFileView,
  resolveMcpServerSecretInputs,
  SAFE_MCP_SERVER_ID_RE,
  mcpIndexRowHasDefinition,
  validateMcpCommandDefinition,
  validateMcpHttpDefinition,
  validateMcpOAuthDefinition,
} from './mcp-server-security';
import {
  heldMcpServerSecrets,
  MCP_SERVER_SECRETS_DOCUMENT_BASE_BYTES,
  MCP_SERVER_SECRETS_STRIPPED_VERSION,
  mcpServerSecretsDocumentBytes,
  mcpServerSecretsEncodedEntryBytes,
  mcpServerEntryGeneration,
  mcpServerSecretsEntry,
  mcpServerVaultKey,
  mcpServerSecretsHeldEntryBytes,
  mergeMcpServerSecrets,
  sameMcpServerSecretsDocument,
  sameMcpServerSecretsEntry,
  withMcpServerSecrets,
  type McpServerSecretsDocument,
  type McpServerSecretsEntrySlots,
  type McpServerSecretsStore,
} from '../vault/mcp-server-secrets-document';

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
  | 'state_changed'
  | 'previous_removal_pending'
  | 'source_changed'
  | 'scope_changed';

export class McpRemovalRefusedError extends Error {
  constructor(readonly code: McpRemovalRefusalCode) {
    super(
      "Couldn't delete this MCP server safely. Use repair to check it and remove it.",
    );
    this.name = 'McpRemovalRefusedError';
  }
}

export class McpServerUnlinkError extends Error {
  declare readonly cause?: unknown;

  constructor(cause: unknown) {
    super("Couldn't delete this MCP server's definition.");
    this.name = 'McpServerUnlinkError';
    this.cause = cause;
  }
}

export class McpServerSecretsUnavailableError extends ExecutionSecretSourceUnavailableError {
  constructor() {
    super(
      'MCP server secrets are unavailable.',
      MCP_SERVER_SECRETS_UNAVAILABLE_REPAIR,
    );
    this.name = 'McpServerSecretsUnavailableError';
  }
}

export class McpPublicationUncertainError extends Error {
  declare readonly cause?: unknown;

  constructor(cause: unknown) {
    super("Couldn't confirm this MCP server change was saved.");
    this.name = 'McpPublicationUncertainError';
    this.cause = cause;
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function curatedProviderRequirement(
  servers: readonly unknown[],
  curatedKey: string,
): boolean | undefined {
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

function withListedMcpServerSecrets(
  document: McpServerSecretsDocument,
  names: readonly string[],
): McpServerSecretsDocument {
  const listed = new Set(names);
  return {
    version: document.version,
    servers: Object.fromEntries(
      Object.entries(document.servers).filter(([id]) =>
        listed.has(`server-${id}.json`),
      ),
    ),
  };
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

export interface McpServerFileRead {
  readonly file: McpServerFileDocument;
  readonly revision: string;
}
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
  vaultSlots: McpServerVaultSlots;
  vaultGeneration: McpServerVaultGeneration;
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

function isMcpServerScope(value: unknown): value is McpServerScope {
  return value === 'device' || value === 'account';
}

function isMcpHttpAuthHandler(value: unknown): value is McpHttpAuthHandler {
  return value === 'canopy' || value === 'provider' || value === 'account';
}

function salvageIndexEntry(value: unknown): McpServerIndexEntry | undefined {
  if (!isJsonObject(value)) return undefined;
  const {
    scope,
    authHandler,
    accountConnectionId,
    urlHost,
    urlScheme,
    logoUrl,
    curatedKey,
    ...core
  } = value;
  if (!isMcpServerIndexEntry(core)) return undefined;
  if (hasDuplicate(core.configs.map((config) => config.id))) return undefined;
  const text = (field: unknown): field is string => typeof field === 'string';
  return {
    ...core,
    ...(isMcpServerScope(scope) ? { scope } : {}),
    ...(isMcpHttpAuthHandler(authHandler) ? { authHandler } : {}),
    ...(text(accountConnectionId) ? { accountConnectionId } : {}),
    ...(text(urlHost) ? { urlHost } : {}),
    ...(text(urlScheme) ? { urlScheme } : {}),
    ...(text(logoUrl) ? { logoUrl } : {}),
    ...(text(curatedKey) ? { curatedKey } : {}),
  };
}

function lenientRoutingRows(
  rows: readonly unknown[],
): CatalogMcpServerIndexRoutingRow[] {
  return rows.flatMap((row): CatalogMcpServerIndexRoutingRow[] => {
    if (
      !isJsonObject(row) ||
      typeof row.id !== 'string' ||
      row.id.length === 0 ||
      row.id.length > 256
    ) {
      return [];
    }
    return [
      {
        id: row.id,
        ...(isMcpServerScope(row.scope) ? { scope: row.scope } : {}),
        ...(isMcpHttpAuthHandler(row.authHandler)
          ? { authHandler: row.authHandler }
          : {}),
        ...(typeof row.accountConnectionId === 'string'
          ? { accountConnectionId: row.accountConnectionId }
          : {}),
      },
    ];
  });
}

function presentIndexDocument(read: DocumentRead): {
  index: McpServersIndexDocument;
  state: CatalogMcpServerIndexState;
  routing?: CatalogMcpServerIndexRoutingRow[];
} {
  const empty: McpServersIndexDocument = { version: 1, servers: [] };
  if ('error' in read) {
    return {
      index: empty,
      state: isAbsentError(read.error) ? 'absent' : 'unusable',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return { index: empty, state: 'unusable' };
  }
  if (!isJsonObject(parsed) || !Array.isArray(parsed.servers)) {
    return { index: empty, state: 'presentation' };
  }
  const routing = lenientRoutingRows(parsed.servers);
  if (parsed.version !== 1) {
    return { index: empty, state: 'presentation', routing };
  }
  const servers = parsed.servers.flatMap(
    (entry) => salvageIndexEntry(entry) ?? [],
  );
  return { index: { version: 1, servers }, state: 'presentation', routing };
}

function keepPresentDefinitions(
  index: McpServersIndexDocument,
  definitionNames: readonly string[] | null,
): McpServersIndexDocument {
  if (definitionNames === null) return index;
  const names = new Set(definitionNames.map((name) => name.toLowerCase()));
  return {
    ...index,
    servers: index.servers.filter(
      (entry): boolean =>
        !isClassifiableIndexEntry(entry) ||
        mcpIndexRowHasDefinition(entry.id, names),
    ),
  };
}

async function readDocumentAt(path: string): Promise<DocumentRead> {
  try {
    return { text: await fs.readFile(path, 'utf8') };
  } catch (error) {
    return { error };
  }
}

const INDEX_LISTING_READ_ATTEMPTS = 3;

export async function readMcpServerIndexListing(dataRoot: string): Promise<{
  readonly state: CatalogMcpServerIndexState;
  readonly servers: CatalogMcpServerIndexEntry[];
}> {
  const dir = resolve(dataRoot, 'mcp-servers');
  for (let attempt = 1; ; attempt += 1) {
    const read = await readDocumentAt(join(dir, 'index.json'));
    const current = classifyIndexDocument(read);
    const presented =
      current.kind === 'valid'
        ? { index: current.value.index, state: 'valid' as const }
        : presentIndexDocument(read);
    let definitionNames: string[] | null = [];
    if (presented.index.servers.length > 0) {
      try {
        definitionNames = await fs.readdir(dir);
      } catch (error) {
        definitionNames = isAbsentError(error) ? [] : null;
      }
    }
    const kept = keepPresentDefinitions(presented.index, definitionNames);
    if (
      kept.servers.length !== presented.index.servers.length &&
      attempt < INDEX_LISTING_READ_ATTEMPTS
    ) {
      const again = await readDocumentAt(join(dir, 'index.json'));
      if (!('text' in read) || !('text' in again) || again.text !== read.text)
        continue;
    }
    return {
      state: presented.state,
      servers: toProtocolIndexEntries(withNormalizedCreatedAt(kept).servers),
    };
  }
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
  return {
    kind: 'valid',
    value: {
      raw: parsed.value,
      file,
      vaultSlots: readMcpServerVaultSlots(parsed.value),
      vaultGeneration: readMcpServerVaultGeneration(parsed.value),
    },
  };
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

type VaultSlotsMarker =
  | 'keep'
  | {
      readonly slots: readonly string[];
      readonly generation: 'kept' | 'none' | { readonly id: string };
    };

function overlayServerDocument(
  current: JsonObject | undefined,
  server: McpServerData,
  marker: VaultSlotsMarker,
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
  const kept = extensions(current, SERVER_FILE_FIELDS);
  if (marker !== 'keep') {
    delete kept[MCP_SERVER_VAULT_SLOTS_KEY];
    if (marker.slots.length === 0 || marker.generation !== 'kept')
      delete kept[MCP_SERVER_VAULT_GENERATION_KEY];
  }
  return {
    ...kept,
    ...(marker !== 'keep' &&
    marker.slots.length > 0 &&
    typeof marker.generation === 'object'
      ? { [MCP_SERVER_VAULT_GENERATION_KEY]: marker.generation.id }
      : {}),
    ...(marker !== 'keep' && marker.slots.length > 0
      ? { [MCP_SERVER_VAULT_SLOTS_KEY]: [...marker.slots] }
      : {}),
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
): {
  text: string;
  file: McpServerFileDocument;
  vaultSlots: McpServerVaultSlots;
} {
  const text = JSON.stringify(value, null, 2);
  const state = classifyServerDocument({ text }, id);
  if (state.kind !== 'valid') {
    throw new Error(
      `Invalid MCP server: ${state.kind === 'absent' ? 'empty' : state.detail}`,
    );
  }
  return { text, file: state.value.file, vaultSlots: state.value.vaultSlots };
}

function strippedServer(
  server: McpServerData,
  slots: McpServerSecretsEntrySlots,
  generation: string | undefined,
  kept: ReadonlySet<string>,
): {
  server: McpServerData;
  marker: string[];
  collided: boolean;
} {
  const held = new Map(Object.entries(slots));
  const seen = new Set<string>();
  const collisions = new Set<string>();
  for (const { slot } of mcpServerStoredSecretSlotsLazy(server)) {
    if (seen.has(slot)) collisions.add(slot);
    seen.add(slot);
  }
  const marker = new Set<string>();
  const stripped = mapMcpServerStoredSecretValues(
    server,
    ({ slot, value, destination }) => {
      if (value.length === 0 || collisions.has(slot) || kept.has(slot))
        return value;
      const key = mcpServerVaultKey(generation, slot);
      const entry = key === undefined ? undefined : held.get(key);
      if (entry?.value !== value || entry.destination !== destination)
        return value;
      marker.add(slot);
      return '';
    },
  );
  return {
    server: stripped,
    marker: [...marker],
    collided: collisions.size > 0,
  };
}

function setRawString(
  target: unknown,
  key: string,
  value: string | undefined,
): void {
  if (
    value !== undefined &&
    isJsonObject(target) &&
    typeof target[key] === 'string'
  )
    target[key] = value;
}

function withRawStoredSecretValues(
  raw: JsonObject,
  server: McpServerData,
  marker: readonly string[],
  keepGeneration: boolean,
): JsonObject {
  const next = structuredClone(raw);
  const rawServer = child(next, 'server');
  const rawDefinition = child(rawServer, 'definition');
  const { definition } = server;
  const rawHeaders = child(rawDefinition, 'headers');
  for (const [name, value] of Object.entries(definition.headers ?? {}))
    setRawString(rawHeaders, name, value);
  setRawString(
    child(rawDefinition, 'oauth'),
    'clientSecret',
    definition.oauth?.clientSecret,
  );
  const rawConfigs = objectsById(child(rawServer, 'configs'));
  for (const config of server.configs) {
    const rawConfig = rawConfigs.get(config.id);
    const rawEnv = child(rawConfig, 'envVars');
    for (const [key, value] of Object.entries(config.envVars))
      setRawString(rawEnv, key, value);
    const rawExtra = child(rawConfig, 'extraHeaders');
    for (const [name, value] of Object.entries(config.extraHeaders))
      setRawString(rawExtra, name, value);
    setRawString(rawConfig, 'authToken', config.authToken);
  }
  if (marker.length > 0) next[MCP_SERVER_VAULT_SLOTS_KEY] = [...marker];
  else delete next[MCP_SERVER_VAULT_SLOTS_KEY];
  if (marker.length === 0 || !keepGeneration)
    delete next[MCP_SERVER_VAULT_GENERATION_KEY];
  return next;
}

function newVaultGeneration(held: McpServerSecretsEntrySlots): string {
  const keys = Object.keys(held);
  let generation: string;
  do generation = randomUUID();
  while (keys.some((key) => key.startsWith(`${generation}:`)));
  return generation;
}

interface MarkedServerFile {
  readonly file: McpServerFileDocument;
  readonly vaultSlots: McpServerVaultSlots;
  readonly vaultGeneration: McpServerVaultGeneration;
}

function parseServerRaw(text: string, id: string): MarkedServerFile {
  const parsed: unknown = JSON.parse(text);
  return {
    file: normalizePersistedMcpServerFile(parsed, id),
    vaultSlots: readMcpServerVaultSlots(parsed),
    vaultGeneration: readMcpServerVaultGeneration(parsed),
  };
}

export type StoredMcpServers = (
  held: McpServerSecretsDocument | undefined,
) => readonly McpServerData[];

export type McpServerSlotsNeeded = (id: string, slot: string) => boolean;

function mergeForValues(
  id: string,
  server: McpServerData,
  held: McpServerSecretsDocument | undefined,
  vaultSlots: McpServerVaultSlots,
  vaultGeneration: McpServerVaultGeneration,
  needs?: McpServerSlotsNeeded,
): McpServerData {
  if (!hasMcpServerVaultSlots(vaultSlots)) return server;
  const merged =
    held === undefined
      ? server
      : mergeMcpServerSecrets(id, server, held, vaultSlots, vaultGeneration);
  if (
    needs === undefined
      ? mcpServerHasUnfilledVaultSlot(merged, vaultSlots)
      : mcpServerStoredSecretSlots(merged).some(
          ({ slot, value }) =>
            value.length === 0 &&
            isMcpServerVaultSlot(vaultSlots, slot) &&
            needs(id, slot),
        )
  )
    throw new McpServerSecretsUnavailableError();
  return merged;
}

function hasLostVaultSlot(
  { file: { server }, vaultSlots, vaultGeneration }: ServerDoc,
  held: McpServerSecretsDocument | undefined,
): boolean {
  const inFile = new Map(
    mcpServerStoredSecretSlots(server).map(({ slot, value }) => [slot, value]),
  );
  const saved = held && heldMcpServerSecrets(held, server.definition.id);
  const inVault = new Map(Object.entries(saved ?? {}));
  const marked = vaultSlots === 'every-empty-slot' ? inFile.keys() : vaultSlots;
  return [...marked].some((slot) => {
    const key = mcpServerVaultKey(vaultGeneration, slot);
    return !inFile.get(slot) && !(key && inVault.get(key)?.value);
  });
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

function mayNeedUrlBackfill(entry: McpServerIndexEntry): boolean {
  return lacksUrlIndexFields(entry) && /^[a-f0-9-]{1,256}$/.test(entry.id);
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

const INDEX_REPLY_NAME_MAX = 512;
const INDEX_REPLY_DESCRIPTION_MAX = 16_384;

function toProtocolIndexEntry(
  entry: McpServerIndexEntry,
): CatalogMcpServerIndexEntry | null {
  if (entry.id.length === 0 || entry.id.length > 256) return null;
  return {
    id: entry.id,
    name: entry.name.slice(0, INDEX_REPLY_NAME_MAX),
    description: entry.description.slice(0, INDEX_REPLY_DESCRIPTION_MAX),
    type: entry.type,
    configs: entry.configs.map((c) => ({
      id: c.id,
      name: c.name.slice(0, INDEX_REPLY_NAME_MAX),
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

function toProtocolIndexEntries(
  entries: readonly McpServerIndexEntry[],
): CatalogMcpServerIndexEntry[] {
  return entries.flatMap((entry) => toProtocolIndexEntry(entry) ?? []);
}

export type McpProcessFileLock = <T>(
  paths: readonly string[],
  work: () => Promise<T>,
) => Promise<T>;

const RENAME_RETRY_DELAYS_MS = [50, 100, 150, 200, 250] as const;
const RETRIED_RENAME_CODES: readonly string[] = ['EPERM', 'EACCES', 'EBUSY'];

async function renameWithRetry(source: string, target: string): Promise<void> {
  await retryTransientFs(() => fs.rename(source, target));
}

async function retryTransientFs(work: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await work();
      return;
    } catch (error) {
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

const PUBLICATION_JOURNAL_FILE = '.index-publication.json';

type PublicationJournal = {
  version: 1;
  op: 'save';
  serverId: string;
  definitionSha256: string;
  indexEntry: McpServerIndexEntry;
};

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function parsePublicationJournal(text: string): PublicationJournal | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isJsonObject(value) || value.version !== 1) return undefined;
  const { serverId, definitionSha256, indexEntry } = value;
  if (
    typeof serverId !== 'string' ||
    serverId.length > 256 ||
    !SAFE_MCP_SERVER_ID_RE.test(serverId)
  ) {
    return undefined;
  }
  if (
    value.op !== 'save' ||
    typeof definitionSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(definitionSha256) ||
    !isMcpServerIndexEntry(indexEntry) ||
    indexEntry.id !== serverId ||
    indexEntryProblem(indexEntry) !== undefined
  ) {
    return undefined;
  }
  return { version: 1, op: 'save', serverId, definitionSha256, indexEntry };
}

function asRemovalRefusal(error: unknown): unknown {
  if (!(error instanceof McpConfigStateError)) return error;
  return error.state === 'orphaned'
    ? new McpRemovalRefusedError('index_missing')
    : new McpRemovalRefusedError(`${error.document}_${error.state}`);
}

export type McpDeleteWriteGuard = (write: () => Promise<void>) => Promise<void>;

export type McpDeleteScopeGate = (
  commit: (guardWrite?: McpDeleteWriteGuard) => Promise<void>,
) => Promise<void>;

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('Operation cancelled');
}

function abortReasonOf(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('Operation cancelled', 'AbortError');
}

export interface McpServerDiskRepositoryOptions {
  readonly withProcessFileLock?: McpProcessFileLock;
  readonly rename?: (source: string, target: string) => Promise<void>;
  readonly removalEvidence?: McpRemovalEvidenceHost;
  readonly warn?: (message: string, error: unknown) => void;
  readonly listCuratedCatalog?: () => Promise<{
    readonly servers: readonly unknown[];
  }>;
  readonly secrets?: McpServerSecretsStore;
  readonly strip?: boolean;
  readonly pendingRemovalServerIds?: () => Promise<{
    readonly serverIds: ReadonlySet<string>;
    readonly incomplete: boolean;
  }>;
}

type SecretsRead = McpServerSecretsDocument | 'unavailable';

const EMPTY_SECRETS_DOCUMENT: McpServerSecretsDocument = Object.freeze({
  version: 1,
  servers: Object.freeze({}),
});

type MarkedServer = readonly [
  id: string,
  server: McpServerData | undefined,
  vaultSlots: McpServerVaultSlots,
  vaultGeneration: McpServerVaultGeneration,
];

type StripOutcome =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'kept' }
  | { readonly kind: 'stripped'; readonly text: string };

type SecretsSync = 'committed' | 'failed';

function planSecretsDocument(
  held: McpServerSecretsDocument,
  servers: readonly MarkedServer[],
  maxBytes: number,
): {
  readonly next: McpServerSecretsDocument;
  readonly skipped: ReadonlySet<string>;
} {
  const skipped = new Set<string>();
  const growing: {
    id: string;
    slots: McpServerSecretsEntrySlots;
    bytes: number;
    heldBytes: number;
  }[] = [];
  let next = held;
  for (const [id, server, vaultSlots, vaultGeneration] of servers) {
    let slots: McpServerSecretsEntrySlots | undefined;
    let bytes = 0;
    if (server !== undefined) {
      const generation = mcpServerEntryGeneration(held, vaultGeneration);
      if (generation === null) continue;
      const entry = mcpServerSecretsEntry(
        id,
        mergeMcpServerSecrets(id, server, held, vaultSlots, generation),
        maxBytes,
        generation,
      );
      if (entry === undefined) {
        skipped.add(id);
        continue;
      }
      if (entry.bytes > 0) ({ slots, bytes } = entry);
    }
    const current = heldMcpServerSecrets(next, id);
    if (sameMcpServerSecretsEntry(current, slots)) continue;
    const heldBytes =
      current === undefined
        ? 0
        : mcpServerSecretsEncodedEntryBytes(id, current);
    if (slots !== undefined && bytes > heldBytes)
      growing.push({ id, slots, bytes, heldBytes });
    else next = withMcpServerSecrets(next, id, slots);
  }
  if (growing.length > 0) {
    let size = mcpServerSecretsDocumentBytes(next);
    let entries = Object.keys(next.servers).length;
    for (const { id, slots, bytes, heldBytes } of growing) {
      const grows =
        bytes - heldBytes + (heldBytes === 0 && entries > 0 ? 1 : 0);
      if (size + grows > maxBytes) {
        skipped.add(id);
        continue;
      }
      size += grows;
      if (heldBytes === 0) entries += 1;
      next = withMcpServerSecrets(next, id, slots);
    }
  }
  return { next, skipped };
}

function sameVaultSlots(
  a: McpServerVaultSlots,
  b: ReadonlySet<string>,
): boolean {
  if (a === 'every-empty-slot') return false;
  return a.size === b.size && [...a].every((slot) => b.has(slot));
}

function sameStoredSecretSlots(a: McpServerData, b: McpServerData): boolean {
  const left = mcpServerStoredSecretSlots(a);
  const right = mcpServerStoredSecretSlots(b);
  return (
    left.length === right.length &&
    left.every((slot, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        slot.slot === other.slot &&
        slot.value === other.value &&
        slot.destination === other.destination
      );
    })
  );
}

function hasStripCandidate(server: McpServerData): boolean {
  const kept = mcpServerFileKeptSlots(server);
  const seen = new Set<string>();
  let candidate = false;
  for (const { slot, value } of mcpServerStoredSecretSlotsLazy(server)) {
    if (seen.has(slot)) return false;
    seen.add(slot);
    if (value.length > 0 && !kept.has(slot)) candidate = true;
  }
  return candidate;
}

const VALID_REMOVAL_CONFIG_ID = /^[a-f0-9-]{1,256}$/;

export class McpServerDiskRepository {
  private readonly serverMutations = new Map<string, Promise<unknown>>();
  private diskMutation: Promise<unknown> = Promise.resolve();
  private readonly dir: string;
  private readonly indexPath: string;
  private readonly curatedCatalogPath: string;
  private readonly withProcessFileLock: McpProcessFileLock | undefined;
  private readonly rename: (source: string, target: string) => Promise<void>;
  private readonly removalEvidence: McpRemovalEvidenceHost | undefined;
  private readonly journalPath: string;
  private readonly warn: (message: string, error: unknown) => void;
  private readonly listCuratedCatalog:
    | McpServerDiskRepositoryOptions['listCuratedCatalog']
    | undefined;
  private readonly secrets: McpServerSecretsStore | undefined;
  private readonly strip: boolean;
  private readonly pendingRemovalServerIds:
    | McpServerDiskRepositoryOptions['pendingRemovalServerIds']
    | undefined;
  private readonly stripSkipped = new Map<string, string>();
  private stripQueued = false;
  private queuedStrip: Promise<void> = Promise.resolve();
  private stripRetryAt = 0;
  private stripSignal: AbortSignal | undefined;

  constructor(
    readonly dataRoot: string,
    options?: McpServerDiskRepositoryOptions,
  ) {
    this.dir = resolve(dataRoot, 'mcp-servers');
    this.indexPath = join(this.dir, 'index.json');
    this.curatedCatalogPath = join(this.dir, 'curated-catalog.json');
    this.withProcessFileLock = options?.withProcessFileLock;
    this.rename = options?.rename ?? renameWithRetry;
    this.removalEvidence = options?.removalEvidence;
    this.journalPath = join(this.dir, PUBLICATION_JOURNAL_FILE);
    this.warn = options?.warn ?? ((): void => undefined);
    this.listCuratedCatalog = options?.listCuratedCatalog;
    this.secrets = options?.secrets;
    this.strip = options?.strip === true;
    this.pendingRemovalServerIds = options?.pendingRemovalServerIds;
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
    return this.withDiskQueue(() => this.withProcessLock(mutation));
  }

  private withDiskQueue<T>(turn: () => Promise<T>): Promise<T> {
    const next = this.diskMutation.then(turn, turn);
    this.diskMutation = next.catch((): void => undefined);
    return next;
  }

  private withProcessLock<T>(mutation: () => Promise<T>): Promise<T> {
    return this.withProcessFileLock
      ? this.withProcessFileLock([this.indexPath], mutation)
      : mutation();
  }

  private readDoc(path: string): Promise<DocumentRead> {
    return readDocumentAt(path);
  }

  private async readSecrets(
    store: McpServerSecretsStore,
  ): Promise<SecretsRead> {
    try {
      return (await store.read()) ?? EMPTY_SECRETS_DOCUMENT;
    } catch {
      return 'unavailable';
    }
  }

  private syncSecrets(
    store: McpServerSecretsStore,
    held: SecretsRead,
    id: string,
    server: McpServerData | undefined,
  ): Promise<SecretsSync> {
    return this.syncSecretsOf(store, held, [
      [id, server, NO_MCP_SERVER_VAULT_SLOTS, undefined],
    ]);
  }

  private async writeSecretsEntry(
    store: McpServerSecretsStore,
    held: McpServerSecretsDocument,
    id: string,
    slots: McpServerSecretsEntrySlots,
    versionChanged = false,
  ): Promise<SecretsSync> {
    const wanted = Object.keys(slots).length > 0 ? slots : undefined;
    if (
      !versionChanged &&
      sameMcpServerSecretsEntry(heldMcpServerSecrets(held, id), wanted)
    )
      return 'committed';
    try {
      await store.write(withMcpServerSecrets(held, id, wanted));
      return 'committed';
    } catch (error) {
      this.warn('MCP server secrets could not be written to the vault', error);
      return 'failed';
    }
  }

  private async syncSecretsOf(
    store: McpServerSecretsStore,
    held: SecretsRead,
    servers: readonly MarkedServer[],
  ): Promise<SecretsSync> {
    if (held === 'unavailable') {
      this.warn(
        'MCP server secrets were not updated: the vault document could not be read',
        undefined,
      );
      return 'failed';
    }
    try {
      const { next, skipped } = planSecretsDocument(
        held,
        servers,
        store.maxBytes,
      );
      skipped.forEach(() =>
        this.warn(
          'MCP server secrets could not be written to the vault',
          undefined,
        ),
      );
      if (next !== held) await store.write(next);
      return skipped.size > 0 ? 'failed' : 'committed';
    } catch (error) {
      this.warn('MCP server secrets could not be written to the vault', error);
      return 'failed';
    }
  }

  private async readSecretsForValues(
    store: McpServerSecretsStore | undefined,
  ): Promise<McpServerSecretsDocument | undefined> {
    const held = store ? await this.readSecrets(store) : undefined;
    if (held !== 'unavailable') return held;
    this.warn(
      'MCP server secrets were read from the server files that keep them, and stripped ones are unavailable: the vault document could not be read',
      undefined,
    );
    return undefined;
  }

  private async writeSecrets(
    store: McpServerSecretsStore,
    current: McpServerSecretsDocument,
    next: McpServerSecretsDocument,
  ): Promise<void> {
    try {
      if (!sameMcpServerSecretsDocument(current, next)) await store.write(next);
    } catch (error) {
      this.warn('MCP server secrets could not be written to the vault', error);
    }
  }

  private async pinnedRemovalServerIds(): Promise<
    ReadonlySet<string> | undefined
  > {
    try {
      const pinned = new Set<string>();
      if (this.removalEvidence)
        for (const receipt of await new McpConfigRemovalEvidence(
          this.removalEvidence,
        ).listReceipts())
          pinned.add(receipt.serverId);
      const pending = await this.pendingRemovalServerIds?.();
      if (pending?.incomplete) {
        this.warn(
          'MCP server secrets were not stripped: pending uninstalls could not be read',
          undefined,
        );
        return undefined;
      }
      for (const id of pending?.serverIds ?? []) pinned.add(id);
      return pinned;
    } catch (error) {
      this.warn(
        'MCP server secrets were not stripped: removal receipts could not be read',
        error,
      );
      return undefined;
    }
  }

  private queueStrip(): void {
    if (this.stripQueued || Date.now() < this.stripRetryAt) return;
    this.stripQueued = true;
    this.queuedStrip = this.importSecrets(this.stripSignal)
      .catch((error: unknown): void => {
        this.warn('MCP server secrets were not stripped', error);
      })
      .finally((): void => {
        this.stripQueued = false;
      });
  }

  backgroundStripSettled(): Promise<void> {
    return this.queuedStrip;
  }

  private blockStrip(): void {
    this.stripRetryAt = Date.now() + 5 * 60_000;
  }

  private async mayHoldServerFiles(): Promise<boolean> {
    try {
      return (await fs.readdir(this.dir)).some(isServerFileName);
    } catch (error) {
      return !isAbsentError(error);
    }
  }

  private async dropSecrets(id: string): Promise<void> {
    const store = this.secrets;
    if (!store) return;
    await this.syncSecrets(store, await this.readSecrets(store), id, undefined);
  }

  async importSecrets(signal?: AbortSignal): Promise<void> {
    const store = this.secrets;
    if (signal) this.stripSignal = signal;
    if (!store || signal?.aborted) return;
    await this.withDiskQueue(async () => {
      if (signal?.aborted) return;
      const held = await this.readSecrets(store);
      if (held === 'unavailable') return;
      if (
        Object.keys(held.servers).length === 0 &&
        !(await this.mayHoldServerFiles())
      )
        return;
      if (signal?.aborted) return;
      await this.withProcessLock(() => this.importSecretsLocked(store, signal));
    });
  }

  private async importSecretsLocked(
    store: McpServerSecretsStore,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (signal?.aborted) return;
    const recovered = await this.recoverPublication().then(
      (): boolean => true,
      (error: unknown): boolean => {
        this.warn('MCP publication recovery failed', error);
        return false;
      },
    );
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch (error) {
      if (!isAbsentError(error)) {
        this.warn('MCP server secrets were not imported', error);
        return;
      }
      names = [];
    }
    const current = await this.readSecrets(store);
    if (current === 'unavailable') {
      this.warn(
        'MCP server secrets were not updated: the vault document could not be read',
        undefined,
      );
      return;
    }
    const pinned =
      this.strip && recovered ? await this.pinnedRemovalServerIds() : undefined;
    if (pinned !== undefined) {
      await this.stripSecretsLocked(store, signal, names, current, pinned);
      return;
    }
    if (this.strip) this.blockStrip();
    const servers: [string, McpServerSecretsEntrySlots][] = [];
    let bytes = MCP_SERVER_SECRETS_DOCUMENT_BASE_BYTES;
    for (const name of names) {
      if (signal?.aborted) return;
      const id = /^server-(.+)\.json$/.exec(name)?.[1];
      if (
        id === undefined ||
        id.length > 256 ||
        !SAFE_MCP_SERVER_ID_RE.test(id)
      )
        continue;
      const read = await this.readRegularFile(this.serverPath(id), true);
      const server =
        read === 'irregular' ? undefined : classifyServerDocument(read, id);
      const budget = store.maxBytes - bytes - (servers.length > 0 ? 1 : 0);
      let slots: McpServerSecretsEntrySlots | undefined;
      let entryBytes: number | undefined;
      const generation =
        server?.kind === 'valid'
          ? mcpServerEntryGeneration(current, server.value.vaultGeneration)
          : null;
      if (server?.kind === 'valid' && generation !== null) {
        const entry = mcpServerSecretsEntry(
          id,
          mergeMcpServerSecrets(
            id,
            server.value.file.server,
            current,
            server.value.vaultSlots,
            generation,
          ),
          budget,
          generation,
        );
        slots = entry?.slots;
        entryBytes = entry?.bytes;
      } else {
        slots = heldMcpServerSecrets(current, id);
        if (slots === undefined) continue;
        entryBytes = mcpServerSecretsHeldEntryBytes(id, slots, budget);
      }
      if (slots === undefined || entryBytes === undefined) {
        this.warn(
          'MCP server secrets were not imported: they exceed the vault document bound',
          undefined,
        );
        if (signal?.aborted) return;
        await this.writeSecrets(
          store,
          current,
          withListedMcpServerSecrets(current, names),
        );
        return;
      }
      if (entryBytes === 0) continue;
      bytes += entryBytes + (servers.length > 0 ? 1 : 0);
      servers.push([id, slots]);
    }
    if (signal?.aborted) return;
    await this.writeSecrets(store, current, {
      version: current.version,
      servers: Object.fromEntries(servers),
    });
  }

  private async stripSecretsLocked(
    store: McpServerSecretsStore,
    signal: AbortSignal | undefined,
    names: readonly string[],
    current: McpServerSecretsDocument,
    pinned: ReadonlySet<string>,
  ): Promise<void> {
    const scanned: { id: string; text: string; doc: ServerDoc }[] = [];
    for (const name of names) {
      if (signal?.aborted) return;
      const id = /^server-(.+)\.json$/.exec(name)?.[1];
      if (
        id === undefined ||
        id.length > 256 ||
        !SAFE_MCP_SERVER_ID_RE.test(id)
      )
        continue;
      const read = await this.readRegularFile(this.serverPath(id), true);
      if (read === 'irregular' || !('text' in read)) continue;
      const state = classifyServerDocument(read, id);
      if (state.kind === 'valid')
        scanned.push({ id, text: read.text, doc: state.value });
    }
    const listed = withListedMcpServerSecrets(current, names);
    const { next, skipped } = planSecretsDocument(
      { version: MCP_SERVER_SECRETS_STRIPPED_VERSION, servers: listed.servers },
      scanned.map(({ id, doc }): MarkedServer => [
        id,
        doc.file.server,
        doc.vaultSlots,
        doc.vaultGeneration,
      ]),
      store.maxBytes,
    );
    if (signal?.aborted) return;
    let stored: McpServerSecretsDocument;
    try {
      if (!sameMcpServerSecretsDocument(current, next)) await store.write(next);
      stored = (await store.read()) ?? EMPTY_SECRETS_DOCUMENT;
    } catch (error) {
      this.warn(
        'MCP server secrets were not stripped: the vault document could not be written',
        error,
      );
      this.blockStrip();
      return;
    }
    if (!sameMcpServerSecretsDocument(stored, next)) {
      this.warn(
        'MCP server secrets were not stripped: the vault document did not read back as written',
        undefined,
      );
      this.blockStrip();
      return;
    }
    this.stripRetryAt = 0;
    this.stripSkipped.clear();
    for (const { id, text, doc } of scanned) {
      if (signal?.aborted) return;
      const outcome = this.verifiedStrip(id, doc, stored, skipped, pinned);
      if (outcome.kind === 'unchanged') continue;
      if (outcome.kind === 'kept') {
        this.stripSkipped.set(id, mcpServerFileRevision(text));
        this.warn(
          skipped.has(id)
            ? 'MCP server secrets were kept in a server file: they exceed the vault document bound'
            : 'MCP server secrets were kept in a server file: they did not verify against the vault document',
          undefined,
        );
        continue;
      }
      try {
        await this.writeTextAtomic(this.serverPath(id), outcome.text);
      } catch (error) {
        this.warn(
          'MCP server secrets were not stripped from a server file',
          error,
        );
      }
    }
  }

  private verifiedStrip(
    id: string,
    { raw, file, vaultSlots, vaultGeneration }: ServerDoc,
    stored: McpServerSecretsDocument,
    skipped: ReadonlySet<string>,
    pinned: ReadonlySet<string>,
  ): StripOutcome {
    const generation = mcpServerEntryGeneration(stored, vaultGeneration);
    const merged =
      generation === null
        ? file.server
        : mergeMcpServerSecrets(
            id,
            file.server,
            stored,
            vaultSlots,
            generation,
          );
    const kept = mcpServerFileKeptSlots(merged);
    const stripped = strippedServer(
      merged,
      heldMcpServerSecrets(stored, id) ?? {},
      generation ?? undefined,
      kept,
    );
    const marker = new Set(stripped.marker);
    const moves = mcpServerStoredSecretSlots(file.server).some(
      ({ slot, value }) => value.length > 0 && !kept.has(slot),
    );
    if (!moves && sameVaultSlots(vaultSlots, marker))
      return { kind: 'unchanged' };
    if (
      generation === null ||
      vaultSlots === 'every-empty-slot' ||
      skipped.has(id) ||
      pinned.has(id) ||
      this.serverMutations.has(id) ||
      stripped.collided ||
      mcpServerHasUnfilledVaultSlot(merged, vaultSlots) ||
      mcpServerStoredSecretSlots(merged).some(
        ({ slot, value }) =>
          value.length > 0 && !kept.has(slot) && !marker.has(slot),
      ) ||
      !sameStoredSecretSlots(
        mergeMcpServerSecrets(id, stripped.server, stored, marker, generation),
        merged,
      )
    )
      return { kind: 'kept' };
    const redacted = (server: McpServerData): string =>
      JSON.stringify(mapMcpServerStoredSecretValues(server, () => ''));
    const verifies = (
      output: ReturnType<typeof serializeServerOutput>,
    ): boolean =>
      redacted(output.file.server) === redacted(file.server) &&
      sameStoredSecretSlots(
        mergeMcpServerSecrets(
          id,
          output.file.server,
          stored,
          output.vaultSlots,
          generation,
        ),
        merged,
      );
    const output = serializeServerOutput(
      withRawStoredSecretValues(
        raw,
        stripped.server,
        stripped.marker,
        generation !== undefined,
      ),
      id,
    );
    return verifies(output)
      ? { kind: 'stripped', text: output.text }
      : { kind: 'kept' };
  }

  async readServerWithSecrets(
    id: string,
  ): Promise<McpServerFileDocument | undefined> {
    return (await this.readServersWithSecrets([id])).get(id);
  }

  async readServersWithSecrets(
    ids: Iterable<string>,
    signal?: AbortSignal,
    needs?: McpServerSlotsNeeded,
  ): Promise<ReadonlyMap<string, McpServerFileDocument | undefined>> {
    const reads = await this.readServerFilesWithSecrets(ids, signal, needs);
    return new Map(Array.from(reads, ([id, read]) => [id, read?.file]));
  }

  private async readServerWithSecretsRevision(
    id: string,
  ): Promise<McpServerFileRead | undefined> {
    return (await this.readServerFilesWithSecrets([id])).get(id);
  }

  private readServerFilesWithSecrets(
    ids: Iterable<string>,
    signal?: AbortSignal,
    needs?: McpServerSlotsNeeded,
  ): Promise<ReadonlyMap<string, McpServerFileRead | undefined>> {
    const read = new Map<string, McpServerFileRead | undefined>();
    const readable: string[] = [];
    for (const id of new Set(ids)) {
      read.set(id, undefined);
      if (id.length <= 256 && SAFE_MCP_SERVER_ID_RE.test(id)) readable.push(id);
    }
    if (readable.length === 0) return Promise.resolve(read);
    return this.withDiskMutation(async () => {
      const files: [string, ServerDoc, string][] = [];
      for (const id of readable) {
        signal?.throwIfAborted();
        const document = await this.readRecoveryTarget(
          'server',
          this.serverPath(id),
        );
        const doc = requireMutableState(
          'server',
          classifyServerDocument(document, id),
        );
        if (doc !== undefined && 'text' in document)
          files.push([id, doc, mcpServerFileRevision(document.text)]);
      }
      const marked = files.map(([id, doc]): MarkedServer => [
        id,
        doc.file.server,
        doc.vaultSlots,
        doc.vaultGeneration,
      ]);
      const store = this.secrets;
      const secrets =
        files.length > 0 ? await this.readSecretsForValues(store) : undefined;
      signal?.throwIfAborted();
      const merged = files.map(
        ([id, { file, vaultSlots, vaultGeneration }, revision]) =>
          [
            id,
            {
              ...file,
              server: mergeForValues(
                id,
                file.server,
                secrets,
                vaultSlots,
                vaultGeneration,
                needs,
              ),
            },
            revision,
          ] as const,
      );
      const unfilled = files.some(([, { vaultSlots }], index) => {
        const server = merged[index]?.[1].server;
        return (
          server !== undefined &&
          mcpServerHasUnfilledVaultSlot(server, vaultSlots)
        );
      });
      if (store && secrets !== undefined && !unfilled) {
        const synced = await this.syncSecretsOf(store, secrets, marked);
        if (
          this.strip &&
          synced === 'committed' &&
          secrets.version === MCP_SERVER_SECRETS_STRIPPED_VERSION &&
          files.some(
            ([id, doc, revision]) =>
              this.stripSkipped.get(id) !== revision &&
              hasStripCandidate(doc.file.server),
          )
        )
          this.queueStrip();
      }
      for (const [id, file, revision] of merged)
        read.set(id, { file, revision });
      return read;
    });
  }

  async readRawSecretsMerger(
    signal?: AbortSignal,
  ): Promise<(id: string, read: MarkedServerFile) => McpServerData> {
    const store = this.secrets;
    const held = store
      ? await this.inProbeTurn(signal, () => this.readSecretsForValues(store))
      : undefined;
    return (id, { file, vaultSlots, vaultGeneration }) =>
      mergeForValues(id, file.server, held, vaultSlots, vaultGeneration);
  }

  readServerRawWithSecrets(
    id: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly file: McpServerFileDocument;
    readonly vaultSlots: McpServerVaultSlots;
    readonly merged: () => McpServerData;
  }> {
    const store = this.secrets;
    if (!store)
      return this.readServerRawMarked(id).then(
        ({ file, vaultSlots, vaultGeneration }) => ({
          file,
          vaultSlots,
          merged: () =>
            mergeForValues(
              id,
              file.server,
              undefined,
              vaultSlots,
              vaultGeneration,
            ),
        }),
      );
    const path = this.serverPath(id);
    return this.inProbeTurn(signal, async () => {
      const held = await this.readSecretsForValues(store);
      const read = await this.readRegularFile(path, true);
      if (read === 'irregular')
        throw new McpConfigStateError('server', 'unreadable', 'not a file');
      if ('error' in read) {
        if (isAbsentError(read.error))
          throw new McpConfigNotFoundError('server');
        throw read.error;
      }
      const { file, vaultSlots, vaultGeneration } = parseServerRaw(
        read.text,
        id,
      );
      return {
        file,
        vaultSlots,
        merged: () =>
          mergeForValues(id, file.server, held, vaultSlots, vaultGeneration),
      };
    });
  }

  private inProbeTurn<T>(
    signal: AbortSignal | undefined,
    turn: () => Promise<T>,
  ): Promise<T> {
    if (!signal) return this.withDiskQueue(turn);
    if (signal.aborted) return Promise.reject(abortReasonOf(signal));
    const read = this.withDiskQueue(() =>
      signal.aborted ? Promise.reject(abortReasonOf(signal)) : turn(),
    );
    return new Promise((resolve, reject) => {
      const abandon = (): void => reject(abortReasonOf(signal));
      signal.addEventListener('abort', abandon, { once: true });
      void read
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', abandon));
    });
  }

  async readServerForTransportDigest(
    id: string,
  ): Promise<McpServerFileRead | undefined> {
    if (id.length > 256 || !SAFE_MCP_SERVER_ID_RE.test(id)) return undefined;
    let raw: MarkedServerFile & { readonly revision: string };
    try {
      raw = await this.readServerRawRevision(id);
    } catch (error) {
      if (error instanceof McpConfigNotFoundError) return undefined;
      throw error;
    }
    if (!mcpServerHasUnfilledVaultSlot(raw.file.server, raw.vaultSlots))
      return { file: raw.file, revision: raw.revision };
    return this.readServerWithSecretsRevision(id);
  }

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

  private async recoverBeforeRemoval(): Promise<void> {
    try {
      await this.recoverPublication();
    } catch (error) {
      this.warn('MCP publication recovery failed before a removal turn', error);
    }
  }

  private withRemovalTurn<T>(
    work: (
      evidence: McpConfigRemovalEvidence,
      host: McpRemovalEvidenceHost,
    ) => Promise<T>,
  ): Promise<T> {
    const host = this.removalEvidence;
    if (!host)
      return Promise.reject(
        new Error('Device MCP removal repair is unavailable.'),
      );
    return this.withDiskMutation(async () => {
      await this.recoverBeforeRemoval();
      return work(new McpConfigRemovalEvidence(host), host);
    });
  }

  listRemovalReceipts(): Promise<McpRemovalReceipt[]> {
    const host = this.removalEvidence;
    if (!host)
      return Promise.reject(
        new Error('Device MCP removal repair is unavailable.'),
      );
    return new McpConfigRemovalEvidence(host).listReceipts();
  }

  inspectRemoval(
    id: string,
  ): Promise<InspectMcpRemovalResult & { statePin?: string }> {
    return this.withServerMutation(id, () =>
      this.withRemovalTurn(async (evidence, host) => {
        try {
          if (!(await fs.lstat(this.dir)).isDirectory())
            throw new McpRemovalEvidenceError('unexpected_leaf');
        } catch (error) {
          if (!isAbsentError(error)) throw error;
        }
        const leaf = await host.source(id);
        const inspectedState = randomUUID();
        const indexDoc = await this.readInspectionDocument(this.indexPath);
        const index = classifyIndexDocument(indexDoc).kind;
        const common = { serverId: id, index, inspectedState };
        let documents: Omit<InspectMcpRemovalResult, 'recoveries'> & {
          statePin?: string;
        };
        if (leaf.kind === 'unexpected') {
          documents = { ...common, target: 'unexpected', scope: 'unavailable' };
        } else {
          const source = leaf.kind === 'file' ? leaf.identity : null;
          const serverDoc = await this.readInspectionDocument(
            this.serverPath(id),
          );
          const target = classifyServerDocument(serverDoc, id).kind;
          if ((target === 'absent') !== (source === null))
            throw new McpRemovalRefusedError('state_changed');
          documents = {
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
        const recoveries = (await evidence.find(id)).map(
          ({ recoveryId, custody, credentials, index: stage }) => ({
            recoveryId,
            custody,
            credentials,
            index: stage,
          }),
        );
        if (JSON.stringify(leaf) !== JSON.stringify(await host.source(id)))
          throw new McpRemovalEvidenceError('source_changed');
        return { ...documents, recoveries };
      }),
    );
  }

  prepareForcedRemoval(
    id: string,
    inspectedState: string,
    statePin: string,
  ): Promise<McpRemovalReceipt> {
    return this.withRemovalTurn(async (evidence, host) => {
      const source = mcpRemovalLeafIdentity(await host.source(id));
      const indexDoc = await this.readInspectionDocument(this.indexPath);
      const serverDoc = await this.readInspectionDocument(this.serverPath(id));
      if (
        statePin !==
        mcpRemovalStatePin(
          inspectedState,
          id,
          source,
          'text' in serverDoc ? serverDoc.text : null,
          'text' in indexDoc ? indexDoc.text : null,
          classifyIndexDocument(indexDoc).kind,
        )
      )
        throw new McpRemovalRefusedError('state_changed');
      if (
        (await evidence.find(id)).some(
          (receipt) => receipt.index !== 'complete',
        )
      )
        throw new McpRemovalRefusedError('previous_removal_pending');
      const server = classifyServerDocument(serverDoc, id);
      const configIds =
        server.kind === 'valid'
          ? server.value.file.server.configs.map((config) => config.id)
          : null;
      return evidence.prepare({
        serverId: id,
        source,
        configIds:
          configIds &&
          configIds.length <= 1024 &&
          configIds.every((configId) => VALID_REMOVAL_CONFIG_ID.test(configId))
            ? configIds
            : null,
      });
    });
  }

  validateRemovalCustody(
    id: string,
    recoveryId: string,
  ): Promise<McpRemovalReceipt> {
    return this.withRemovalTurn((evidence) =>
      evidence.validateCustody(id, recoveryId),
    );
  }

  takeRemovalCustody(
    id: string,
    recoveryId: string,
  ): Promise<McpRemovalReceipt> {
    return this.withRemovalTurn(async (evidence) => {
      const receipt = await evidence.takeCustody(id, recoveryId);
      await this.dropSecrets(id);
      return receipt;
    });
  }

  assertRemovalCustodyHeld(
    id: string,
    recoveryId: string,
  ): Promise<McpRemovalReceipt> {
    return this.withRemovalTurn((evidence) =>
      evidence.assertRemoved(id, recoveryId),
    );
  }

  confirmRemovalCredentials(
    id: string,
    recoveryId: string,
  ): Promise<McpRemovalReceipt> {
    return this.withRemovalTurn((evidence) =>
      evidence.confirmCredentials(id, recoveryId),
    );
  }

  reconcileRemovalIndex(
    id: string,
    recoveryId: string,
  ): Promise<McpRemovalReceipt> {
    return this.withRemovalTurn(async (evidence) => {
      const receipt = await evidence.assertRemoved(id, recoveryId);
      if (!receipt.credentials)
        throw new McpRemovalEvidenceError('stage_order');
      const index = classifyIndexDocument(await this.readDoc(this.indexPath));
      if (index.kind === 'valid') {
        if (index.value.index.servers.some((row) => row.id === id)) {
          const text = serializeIndexOutput({
            ...index.value.raw,
            servers: index.value.index.servers.filter((row) => row.id !== id),
          });
          await evidence.assertRemoved(id, recoveryId);
          await this.writeTextAtomic(this.indexPath, text);
        }
        return evidence.confirmIndex(id, recoveryId, 'complete');
      }
      const complete =
        index.kind === 'absent' &&
        !(await this.definitionNames()).some(isServerFileName);
      return evidence.confirmIndex(
        id,
        recoveryId,
        complete ? 'complete' : 'unresolved',
      );
    });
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

  private async publishWithIndex(
    journal: PublicationJournal,
    commitDefinition: () => Promise<void>,
    indexText: string,
  ): Promise<void> {
    await this.writeJournal(journal);
    await commitDefinition();
    await this.writeTextAtomic(this.indexPath, indexText);
    await this.removeJournal();
  }

  private async writeJournal(journal: PublicationJournal): Promise<void> {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      await retryTransientFs(() =>
        fs.writeFile(this.journalPath, JSON.stringify(journal), {
          encoding: 'utf8',
          mode: 0o600,
          flag: 'wx',
        }),
      );
    } catch (error) {
      this.warn('MCP publication journal could not be written', error);
    }
  }

  private async removeJournal(): Promise<void> {
    try {
      await retryTransientFs(() => fs.unlink(this.journalPath));
    } catch (error) {
      if (!isAbsentError(error)) {
        this.warn('MCP publication journal could not be removed', error);
      }
    }
  }

  private async recoverPublication(): Promise<void> {
    const read = await this.readJournal();
    if (read === 'irregular') {
      await this.discardIrregularJournal();
      return;
    }
    if ('error' in read) {
      if (isAbsentError(read.error)) return;
      throw new McpConfigStateError(
        'index',
        'unreadable',
        'publication journal could not be read',
      );
    }
    const journal = parsePublicationJournal(read.text);
    if (journal) {
      const definition = await this.readRecoveryTarget(
        'server',
        this.serverPath(journal.serverId),
      );
      if ('error' in definition && !isAbsentError(definition.error)) {
        throw new McpConfigStateError(
          'server',
          'unreadable',
          'journaled definition could not be read',
        );
      }
      if (
        'text' in definition &&
        sha256(definition.text) === journal.definitionSha256
      ) {
        await this.rollSaveForward(journal.indexEntry);
      }
    }
    await this.removeJournal();
  }

  private readJournal(): Promise<DocumentRead | 'irregular'> {
    return this.readRegularFile(this.journalPath, false);
  }

  private async readRecoveryTarget(
    document: McpConfigDocumentKind,
    path: string,
  ): Promise<DocumentRead> {
    const read = await this.readRegularFile(path, true);
    if (read === 'irregular') {
      throw new McpConfigStateError(document, 'unreadable', 'not a file');
    }
    return read;
  }

  private async discardIrregularJournal(): Promise<void> {
    this.warn('MCP publication journal is not a regular file', undefined);
    try {
      const stats = await fs.lstat(this.journalPath);
      await (stats.isDirectory()
        ? fs.rmdir(this.journalPath)
        : fs.unlink(this.journalPath));
    } catch (error) {
      if (!isAbsentError(error)) {
        this.warn('MCP publication journal could not be removed', error);
      }
    }
  }

  private async readRegularFile(
    path: string,
    followLinks: boolean,
  ): Promise<DocumentRead | 'irregular'> {
    let read: DocumentRead | 'irregular' = 'irregular';
    try {
      await retryTransientFs(async () => {
        const stats = followLinks ? await fs.stat(path) : await fs.lstat(path);
        read = stats.isFile()
          ? { text: await fs.readFile(path, 'utf8') }
          : 'irregular';
      });
    } catch (error) {
      return { error };
    }
    return read;
  }

  private async rollSaveForward(entry: McpServerIndexEntry): Promise<void> {
    const indexDoc = await this.mutableIndexFrom(
      await this.readRecoveryTarget('index', this.indexPath),
      entry.id,
    );
    const text = serializeIndexOutput(overlayIndexEntry(indexDoc, entry));
    if (indexDoc && text === JSON.stringify(indexDoc.raw, null, 2)) return;
    await this.writeTextAtomic(this.indexPath, text);
  }

  async recoverPendingPublication(signal?: AbortSignal): Promise<void> {
    try {
      await fs.lstat(this.journalPath);
    } catch (error) {
      if (isAbsentError(error)) return;
    }
    if (signal?.aborted) return;
    await this.withDiskMutation(async () => {
      if (signal?.aborted) return;
      await this.recoverPublication();
    });
  }

  private async definitionNames(): Promise<string[]> {
    try {
      return await fs.readdir(this.dir);
    } catch (error) {
      if (isAbsentError(error)) return [];
      throw new McpRemovalRefusedError('index_unreadable');
    }
  }

  async storedServers(): Promise<StoredMcpServers> {
    await realPathOrMissing(this.dir);
    const names = (await this.definitionNames()).filter((name) =>
      isServerFileName(name.toLowerCase()),
    );
    const stored = names.map(async (name) => {
      const id = name.slice('server-'.length, -'.json'.length);
      const path = join(this.dir, name);
      const read = await this.readRecoveryTarget('server', path);
      const state = classifyServerDocument(read, id);
      if (state.kind === 'absent') await realPathOrMissing(path);
      return requireMutableState('server', state) ?? [];
    });
    await Promise.allSettled(stored);
    const files = (await Promise.all(stored)).flat();
    return (held) =>
      files.map((document) => {
        if (hasLostVaultSlot(document, held))
          throw new McpServerSecretsUnavailableError();
        return document.file.server;
      });
  }

  readDefaultHttpAuthHandler(): Promise<McpHttpAuthHandler> {
    return readMcpDefaultHttpAuthHandler(this.dataRoot);
  }

  private async currentCuratedCatalog(
    definition:
      | (Pick<McpServerDefinitionData, 'type'> & { readonly curated?: unknown })
      | undefined,
  ): Promise<readonly unknown[] | undefined> {
    if (!this.listCuratedCatalog || !definition) return undefined;
    const curated = normalizeMcpCuratedMetadata(definition);
    if (!curated || curated.requiresProviderAuth !== undefined)
      return undefined;
    try {
      return (await this.listCuratedCatalog()).servers;
    } catch {
      return undefined;
    }
  }

  private async curatedRequiresProviderAuth(
    curatedKey: string,
    catalog: readonly unknown[] | undefined,
  ): Promise<boolean | undefined> {
    if (catalog !== undefined)
      return curatedProviderRequirement(catalog, curatedKey);
    try {
      const raw: unknown = JSON.parse(
        await fs.readFile(this.curatedCatalogPath, 'utf8'),
      );
      return curatedProviderRequirement(
        isJsonObject(raw) && Array.isArray(raw.servers) ? raw.servers : [],
        curatedKey,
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

  async readAccountRoutingEntry(
    serverId: string,
  ): Promise<
    | Pick<McpServerIndexEntry, 'scope' | 'authHandler' | 'accountConnectionId'>
    | undefined
  > {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(this.indexPath, 'utf8'));
    } catch {
      return undefined;
    }
    if (!isJsonObject(parsed) || !Array.isArray(parsed.servers))
      return undefined;
    const entry = lenientRoutingRows(parsed.servers).find(
      (row) => row.id === serverId,
    );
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
    return (await this.readServerRawMarked(id)).file;
  }

  async readServerRawMarked(id: string): Promise<MarkedServerFile> {
    const { file, vaultSlots, vaultGeneration } =
      await this.readServerRawRevision(id);
    return { file, vaultSlots, vaultGeneration };
  }

  private async readServerRawRevision(
    id: string,
  ): Promise<MarkedServerFile & { readonly revision: string }> {
    const filePath = this.serverPath(id);
    let text: string;
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if (isAbsentError(error)) throw new McpConfigNotFoundError('server');
      throw error;
    }
    return {
      ...parseServerRaw(text, id),
      revision: mcpServerFileRevision(text),
    };
  }

  readIndexForMutation(): Promise<McpServersIndexDocument | undefined> {
    return this.withDiskMutation(
      async () =>
        requireMutableState(
          'index',
          classifyIndexDocument(await this.readDoc(this.indexPath)),
        )?.index,
    );
  }

  async readServerForMutation(
    id: string,
  ): Promise<McpServerFileDocument | undefined> {
    return (await this.readServerForMutationMarked(id))?.file;
  }

  readServerForMutationMarked(id: string): Promise<
    | {
        readonly file: McpServerFileDocument;
        readonly vaultSlots: McpServerVaultSlots;
      }
    | undefined
  > {
    return this.withDiskMutation(async () =>
      requireMutableState(
        'server',
        classifyServerDocument(await this.readDoc(this.serverPath(id)), id),
      ),
    );
  }

  async readServerViewForMutation(
    id: string,
  ): Promise<CatalogMcpServerFileView | undefined> {
    const doc = await this.readServerForMutationMarked(id);
    return doc === undefined
      ? undefined
      : projectMcpServerFileView(doc.file, doc.vaultSlots);
  }

  async loadServerView(id: string): Promise<CatalogMcpServerFileView> {
    const { file, vaultSlots } = await this.readServerRawMarked(id);
    return projectMcpServerFileView(file, vaultSlots);
  }

  private async projectPresentDefinitions(
    index: McpServersIndexDocument,
  ): Promise<McpServersIndexDocument> {
    if (index.servers.length === 0) return index;
    return keepPresentDefinitions(
      index,
      await this.definitionNames().catch((): null => null),
    );
  }

  private async readIndexForPresentation(): Promise<{
    index: McpServersIndexDocument;
    state: CatalogMcpServerIndexState;
    routing?: CatalogMcpServerIndexRoutingRow[];
  }> {
    return presentIndexDocument(await this.readDoc(this.indexPath));
  }

  private async readSettledIndex(): Promise<
    { index: McpServersIndexDocument; state: 'valid' | 'absent' } | undefined
  > {
    if (!(await this.journalAbsent())) return undefined;
    const read = await this.readDoc(this.indexPath);
    const current = classifyIndexDocument(read);
    if (current.kind === 'absent') {
      return { index: { version: 1, servers: [] }, state: 'absent' };
    }
    if (current.kind !== 'valid' || !('text' in read)) return undefined;
    if (current.value.index.servers.some(mayNeedUrlBackfill)) return undefined;
    const index = await this.projectPresentDefinitions(current.value.index);
    if (index.servers.length !== current.value.index.servers.length) {
      if (!(await this.journalAbsent())) return undefined;
      const again = await this.readDoc(this.indexPath);
      if (!('text' in again) || again.text !== read.text) return undefined;
    }
    return { index, state: 'valid' };
  }

  private async journalAbsent(): Promise<boolean> {
    try {
      await fs.lstat(this.journalPath);
      return false;
    } catch (error) {
      return isAbsentError(error);
    }
  }

  async loadIndexWithUrlBackfill(): Promise<{
    version: 1;
    servers: CatalogMcpServerIndexEntry[];
    backfilled: boolean;
    state: CatalogMcpServerIndexState;
    routing?: CatalogMcpServerIndexRoutingRow[];
  }> {
    const unlocked = await this.readSettledIndex();
    if (unlocked) {
      return {
        version: 1,
        servers: toProtocolIndexEntries(
          withNormalizedCreatedAt(unlocked.index).servers,
        ),
        backfilled: false,
        state: unlocked.state,
      };
    }
    let index: McpServersIndexDocument;
    let changed = false;
    let state: CatalogMcpServerIndexState;
    let routing: CatalogMcpServerIndexRoutingRow[] | undefined;
    try {
      const result = await this.withDiskMutation(async () => {
        await this.recoverPublication().catch((error: unknown): void => {
          this.warn('MCP publication recovery failed', error);
        });
        const current = requireMutableState(
          'index',
          classifyIndexDocument(await this.readDoc(this.indexPath)),
        );
        if (!current) {
          return {
            index: { version: 1 as const, servers: [] },
            changed: false,
            state: 'absent' as const,
          };
        }
        let didChange = false;
        const servers = await Promise.all(
          current.index.servers.map(
            async (entry): Promise<McpServerIndexEntry> => {
              if (!mayNeedUrlBackfill(entry)) return entry;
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
          state: 'valid' as const,
        };
      });
      index = withNormalizedCreatedAt(result.index);
      changed = result.changed;
      state = result.state;
    } catch (error) {
      if (!(error instanceof McpConfigStateError)) throw error;
      const fallback = await this.withDiskMutation(async () => {
        const presented = await this.readIndexForPresentation();
        return {
          index: await this.projectPresentDefinitions(presented.index),
          state: presented.state,
          routing: presented.routing,
        };
      });
      index = withNormalizedCreatedAt(fallback.index);
      changed = false;
      state = fallback.state;
      routing = fallback.routing;
    }
    return {
      version: 1,
      servers: toProtocolIndexEntries(index.servers),
      backfilled: changed,
      state,
      ...(routing ? { routing } : {}),
    };
  }

  private async readMutableIndex(id: string): Promise<IndexDoc | undefined> {
    return this.mutableIndexFrom(await this.readDoc(this.indexPath), id);
  }

  private async mutableIndexFrom(
    read: DocumentRead,
    id: string,
  ): Promise<IndexDoc | undefined> {
    const current = requireMutableState('index', classifyIndexDocument(read));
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

  private async definitionPolicy(
    id: string,
    definition: McpServerDefinitionData,
    catalog: readonly unknown[] | undefined,
  ): Promise<{
    readonly definition: McpServerDefinitionData;
    readonly requestedHttpAuthHandler: McpHttpAuthHandler | undefined;
    readonly defaultHandler: McpHttpAuthHandler;
    readonly now: string;
  }> {
    const now = new Date().toISOString();
    const resolvedDefinition: McpServerDefinitionData = {
      ...definition,
      id,
      createdAt: now,
      updatedAt: now,
    };
    resolvedDefinition.curated =
      normalizeMcpCuratedMetadata(resolvedDefinition);
    const requestedHttpAuthHandler = normalizeMcpHttpAuthHandler(
      definition.httpAuthHandler,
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
        catalog,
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
    return {
      definition: resolvedDefinition,
      requestedHttpAuthHandler,
      defaultHandler: await this.readDefaultHttpAuthHandler(),
      now,
    };
  }

  private preparePublication(
    id: string,
    policy: Awaited<ReturnType<McpServerDiskRepository['definitionPolicy']>>,
    configs: McpServerConfigData[],
    indexDoc: IndexDoc | undefined,
    current: ServerDoc | undefined,
    routing: Pick<
      CatalogMcpServerSaveParams,
      'accountConnectionId' | 'accountRouting'
    >,
    options: {
      readonly preserveStoredDefinitionTimestamps?: boolean;
      readonly marker: VaultSlotsMarker;
    },
  ): {
    output: ReturnType<typeof serializeServerOutput>;
    entry: McpServerIndexEntry;
    indexText: string;
    resolvedServer: McpServerData;
  } {
    const resolvedDefinition: McpServerDefinitionData = {
      ...policy.definition,
      ...(policy.definition.curated
        ? { curated: { ...policy.definition.curated } }
        : {}),
    };
    const index = indexDoc?.index ?? { version: 1 as const, servers: [] };
    const stored = current?.file.server;

    resolvedDefinition.createdAt = stored
      ? stored.definition.createdAt
      : policy.now;
    if (stored && options.preserveStoredDefinitionTimestamps)
      resolvedDefinition.updatedAt = stored.definition.updatedAt;
    const isCreate = !index.servers.some((entry) => entry.id === id);
    const httpAuthHandler =
      policy.requestedHttpAuthHandler ??
      (isCreate && resolvedDefinition.curated ? 'canopy' : undefined);
    if (resolvedDefinition.type !== 'http' && httpAuthHandler !== undefined) {
      throw new Error('HTTP auth handler is only supported for HTTP servers.');
    }
    resolvedDefinition.httpAuthHandler = httpAuthHandler;

    if (!resolvedDefinition.name || !resolvedDefinition.name.trim()) {
      throw new Error('Server name is required');
    }
    if (!Array.isArray(configs)) {
      throw new Error('Invalid server: configs must be an array');
    }
    for (const c of configs) {
      if (!c.id || !c.name) {
        throw new Error('Each config must have an id and name');
      }
    }
    if (resolvedDefinition.type === 'command') {
      validateMcpCommandDefinition(resolvedDefinition, configs);
    } else if (resolvedDefinition.type === 'http') {
      validateMcpHttpDefinition(resolvedDefinition);
    }
    validateMcpOAuthDefinition(resolvedDefinition);

    const resolvedServer: McpServerData = {
      definition: resolvedDefinition,
      configs,
    };
    const existingIndex = index.servers.findIndex((s) => s.id === id);
    const previousEntry =
      routing.accountRouting === 'clear'
        ? undefined
        : index.servers[existingIndex];
    const effectiveHttpAuthHandler = getMcpHttpAuthDefault(
      resolvedDefinition,
      previousEntry,
      policy.defaultHandler,
    );
    const accountConnectionId =
      routing.accountConnectionId ?? previousEntry?.accountConnectionId;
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

    return {
      output: serializeServerOutput(
        overlayServerDocument(current?.raw, resolvedServer, options.marker),
        id,
      ),
      entry,
      indexText: serializeIndexOutput(overlayIndexEntry(indexDoc, entry)),
      resolvedServer,
    };
  }

  async setConfigEnabled(
    id: string,
    configId: string,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<{ changed: boolean }> {
    if (signal?.aborted) throw new Error('Operation cancelled');
    if (!SAFE_MCP_SERVER_ID_RE.test(id)) {
      throw new Error(`Invalid MCP server id: ${id}`);
    }
    return this.withServerMutation(id, async () => {
      if (signal?.aborted) throw new Error('Operation cancelled');
      const peeked = classifyServerDocument(
        await this.readDoc(this.serverPath(id)),
        id,
      );
      const catalog = await this.currentCuratedCatalog(
        peeked.kind === 'valid'
          ? peeked.value.file.server.definition
          : undefined,
      );
      return this.withDiskMutation(async () => {
        if (signal?.aborted) throw new Error('Operation cancelled');
        await this.recoverPublication();
        if (signal?.aborted) throw new Error('Operation cancelled');
        const current = requireMutableState(
          'server',
          classifyServerDocument(await this.readDoc(this.serverPath(id)), id),
        );
        if (!current) throw new McpConfigNotFoundError('server');
        const stored = current.file.server;
        const target = stored.configs.find((config) => config.id === configId);
        if (!target) throw new McpConfigNotFoundError('config');
        const changed = target.enabled !== enabled;
        const indexDoc = await this.readMutableIndex(id);
        const policy = await this.definitionPolicy(
          id,
          stored.definition,
          catalog,
        );
        const publication = this.preparePublication(
          id,
          policy,
          changed
            ? stored.configs.map((config) =>
                config.id === configId ? { ...config, enabled } : config,
              )
            : stored.configs,
          indexDoc,
          current,
          {},
          { preserveStoredDefinitionTimestamps: !changed, marker: 'keep' },
        );
        if (signal?.aborted) throw new Error('Operation cancelled');
        try {
          if (!changed) {
            await this.writeTextAtomic(this.indexPath, publication.indexText);
            return { changed };
          }
          await this.publishWithIndex(
            {
              version: 1,
              op: 'save',
              serverId: id,
              definitionSha256: sha256(publication.output.text),
              indexEntry: publication.entry,
            },
            () =>
              this.writeTextAtomic(
                this.serverPath(id),
                publication.output.text,
              ),
            publication.indexText,
          );
        } catch (error) {
          throw new McpPublicationUncertainError(error);
        }
        return { changed };
      });
    });
  }

  private async leafSource(id: string): Promise<McpRemovalLeafIdentity | null> {
    const path = this.serverPath(id);
    try {
      if (!(await fs.lstat(dirname(path))).isDirectory())
        throw new McpRemovalRefusedError('server_unreadable');
    } catch (error) {
      if (error instanceof McpRemovalRefusedError) throw error;
      if (isAbsentError(error)) return null;
      throw new McpRemovalRefusedError('server_unreadable');
    }
    try {
      const stats = await fs.lstat(path, { bigint: true });
      if (!stats.isFile() || stats.nlink !== BigInt(1))
        throw new McpRemovalRefusedError('server_unreadable');
      return {
        device: String(stats.dev),
        inode: String(stats.ino),
        birth: String(stats.birthtimeNs),
        modified: String(stats.mtimeNs),
        size: String(stats.size),
      };
    } catch (error) {
      if (error instanceof McpRemovalRefusedError) throw error;
      if (isAbsentError(error)) return null;
      throw new McpRemovalRefusedError('server_unreadable');
    }
  }

  private async preconditionSource(
    id: string,
    precondition?: CatalogMcpServerDeletePrecondition,
  ): Promise<McpRemovalLeafIdentity | null> {
    const absentOnly =
      precondition !== undefined && 'absentOnly' in precondition;
    const source = await this.leafSource(id).catch((error: unknown) => {
      if (absentOnly && error instanceof McpRemovalRefusedError)
        throw new McpRemovalRefusedError('source_changed');
      throw error;
    });
    if (
      precondition !== undefined &&
      source !== null &&
      ('absentOnly' in precondition || !sameLeaf(precondition.source, source))
    )
      throw new McpRemovalRefusedError('source_changed');
    return source;
  }

  private async readDeletion(
    id: string,
    precondition?: CatalogMcpServerDeletePrecondition,
  ): Promise<{
    readonly source: McpRemovalLeafIdentity | null;
    readonly serverDigest: string | null;
    readonly index: IndexDoc | null;
  }> {
    const absentOnly =
      precondition !== undefined && 'absentOnly' in precondition;
    const source = await this.preconditionSource(id, precondition);
    const serverDoc = await this.readDoc(this.serverPath(id));
    const indexRead = await this.readRegularFile(this.indexPath, true);
    const indexDoc =
      indexRead === 'irregular'
        ? { error: new Error('index.json is not a file') }
        : indexRead;
    const server = classifyServerDocument(serverDoc, id);
    const index = classifyIndexDocument(indexDoc);
    if (server.kind !== 'absent' && server.kind !== 'valid') {
      throw new McpRemovalRefusedError(`server_${server.kind}`);
    }
    if (index.kind !== 'absent' && index.kind !== 'valid') {
      throw new McpRemovalRefusedError(`index_${index.kind}`);
    }
    if ((server.kind === 'absent') !== (source === null))
      throw new McpRemovalRefusedError('state_changed');
    const serverDigest =
      'text' in serverDoc
        ? createHash('sha256').update(serverDoc.text).digest('hex')
        : null;
    if (index.kind === 'absent') {
      if (
        server.kind !== 'absent' ||
        (!absentOnly && (await this.definitionNames()).some(isServerFileName))
      ) {
        throw new McpRemovalRefusedError('index_missing');
      }
      return { source, serverDigest, index: null };
    }
    const entry = index.value.index.servers.find((row) => row.id === id);
    const configIds = entry?.configs.map((c) => c.id) ?? [];
    if (
      !absentOnly &&
      configIds.some((cid) => !/^[a-f0-9-]{1,256}$/.test(cid))
    ) {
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
    if (!sameLeaf(source, await this.leafSource(id)))
      throw new McpRemovalRefusedError('state_changed');
    return { source, serverDigest, index: index.value };
  }

  planDelete(
    id: string,
    signal?: AbortSignal,
  ): Promise<{ source: McpRemovalLeafIdentity | null }> {
    if (signal?.aborted)
      return Promise.reject(new Error('Operation cancelled'));
    if (!id || !SAFE_MCP_SERVER_ID_RE.test(id) || id.length > 256) {
      return Promise.reject(new Error(`Invalid MCP server id: ${id}`));
    }
    return this.withServerMutation(id, () =>
      this.withDiskMutation(async () => {
        throwIfCancelled(signal);
        await this.recoverPublication();
        const { source } = await this.readDeletion(id);
        return { source };
      }),
    );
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

    const sent = {
      definition: definitionWithId,
      configs: params.configs,
    };

    const saved = await this.withServerMutation(id, async () => {
      if (signal?.aborted) throw new Error('Operation cancelled');
      const catalog = await this.currentCuratedCatalog(sent.definition).catch(
        (): undefined => undefined,
      );

      if (signal?.aborted) throw new Error('Operation cancelled');
      return this.withDiskMutation(async () => {
        if (signal?.aborted) throw new Error('Operation cancelled');
        await this.recoverPublication();
        if (signal?.aborted) throw new Error('Operation cancelled');
        const indexDoc = await this.readMutableIndex(id);
        const current = requireMutableState(
          'server',
          classifyServerDocument(await this.readDoc(this.serverPath(id)), id),
        );
        const stored = params.definition.id ? current?.file.server : undefined;
        const storedSlots =
          stored !== undefined && current !== undefined
            ? current.vaultSlots
            : NO_MCP_SERVER_VAULT_SLOTS;
        const storedGeneration =
          stored !== undefined ? current?.vaultGeneration : undefined;
        const store = this.secrets;
        const secrets = store ? await this.readSecrets(store) : undefined;
        const held =
          secrets !== undefined && secrets !== 'unavailable'
            ? secrets
            : undefined;
        const carried = new Set<string>();
        const resolved = resolveMcpServerSecretInputs(
          id,
          sender === 'controller'
            ? mergeMcpControllerServerUrls(sent, stored)
            : sent,
          stored && held !== undefined
            ? mergeMcpServerSecrets(
                id,
                stored,
                held,
                storedSlots,
                storedGeneration,
              )
            : stored,
          {
            marked: storedSlots,
            ...(held === undefined && storedSlots !== 'every-empty-slot'
              ? { carried }
              : {}),
          },
        );
        const policy = await this.definitionPolicy(
          id,
          resolved.definition,
          catalog,
        );
        const publication = this.preparePublication(
          id,
          policy,
          resolved.configs,
          indexDoc,
          current,
          params,
          { marker: { slots: [...carried], generation: 'kept' } },
        );
        throwIfCancelled(signal);
        let { output } = publication;
        const document: McpServerSecretsDocument | undefined =
          this.strip && held !== undefined
            ? {
                version: MCP_SERVER_SECRETS_STRIPPED_VERSION,
                servers: held.servers,
              }
            : held;
        const stripping =
          store !== undefined &&
          held !== undefined &&
          document?.version === MCP_SERVER_SECRETS_STRIPPED_VERSION;
        let prune:
          | {
              readonly store: McpServerSecretsStore;
              readonly document: McpServerSecretsDocument;
              readonly next: McpServerSecretsEntrySlots;
            }
          | undefined;
        if (stripping) {
          const heldEntry = heldMcpServerSecrets(document, id);
          const entryUnder = (
            generation: string | undefined,
          ): McpServerSecretsEntrySlots | undefined =>
            mcpServerSecretsEntry(
              id,
              publication.resolvedServer,
              store.maxBytes,
              generation,
            )?.slots;
          const fileGeneration = current?.vaultGeneration;
          const kept =
            fileGeneration === null ? undefined : entryUnder(fileGeneration);
          const unchanged =
            fileGeneration !== null &&
            kept !== undefined &&
            Object.keys(kept).length > 0 &&
            sameMcpServerSecretsEntry(heldEntry, kept);
          const generation =
            unchanged && fileGeneration !== null
              ? fileGeneration
              : newVaultGeneration(heldEntry ?? {});
          const next = unchanged ? kept : entryUnder(generation);
          const additive = { ...heldEntry, ...next };
          const written =
            next === undefined
              ? 'failed'
              : await this.writeSecretsEntry(
                  store,
                  document,
                  id,
                  additive,
                  document.version !== held.version,
                );
          if (written === 'committed' && next !== undefined) {
            const stripped = strippedServer(
              publication.resolvedServer,
              next,
              generation,
              mcpServerFileKeptSlots(publication.resolvedServer),
            );
            output = serializeServerOutput(
              overlayServerDocument(current?.raw, stripped.server, {
                slots: stripped.marker,
                generation:
                  generation === undefined ? 'none' : { id: generation },
              }),
              id,
            );
            if (stripped.collided)
              this.warn(
                'MCP server secrets were saved in the server file: two of its values share one slot name',
                undefined,
              );
            prune = {
              store,
              document: withMcpServerSecrets(document, id, additive),
              next,
            };
          } else
            this.warn(
              'MCP server secrets were saved in the server file: the vault document could not be updated',
              undefined,
            );
        }
        const published = output;
        await this.publishWithIndex(
          {
            version: 1,
            op: 'save',
            serverId: id,
            definitionSha256: sha256(published.text),
            indexEntry: publication.entry,
          },
          () => this.writeTextAtomic(this.serverPath(id), published.text),
          publication.indexText,
        );
        if (store && secrets !== undefined && !stripping)
          await this.syncSecrets(store, secrets, id, published.file.server);
        if (prune !== undefined)
          await this.writeSecretsEntry(
            prune.store,
            prune.document,
            id,
            prune.next,
          );
        return published;
      });
    });

    return projectMcpServerFileView(saved.file, saved.vaultSlots);
  }

  async deleteServer(
    id: string,
    signal?: AbortSignal,
    precondition?: CatalogMcpServerDeletePrecondition,
    scopeGate?: McpDeleteScopeGate,
    clearSignIns?: (configIds: readonly string[]) => Promise<void>,
  ): Promise<void> {
    if (!id || !SAFE_MCP_SERVER_ID_RE.test(id) || id.length > 256) {
      throw new Error(`Invalid MCP server id: ${id}`);
    }
    const targetPath = this.serverPath(id);
    let definitionGone = false;
    let deletedConfigIds: readonly string[] = [];
    const remove = async (guardWrite?: McpDeleteWriteGuard): Promise<void> => {
      throwIfCancelled(signal);
      const deletion = await this.readDeletion(id, precondition);
      if (deletion.index === null) {
        await guardWrite?.(() => Promise.resolve());
        return;
      }
      const index = deletion.index;
      deletedConfigIds =
        index.index.servers
          .find((row) => row.id === id)
          ?.configs.map((config) => config.id) ?? [];
      const latestServerDoc = await this.readDoc(targetPath);
      const latestSource = await this.leafSource(id);
      const afterDigest =
        'text' in latestServerDoc
          ? createHash('sha256').update(latestServerDoc.text).digest('hex')
          : null;
      if (
        deletion.serverDigest !== afterDigest ||
        !sameLeaf(deletion.source, latestSource)
      ) {
        throw new McpRemovalRefusedError('state_changed');
      }
      const write = async (): Promise<void> => {
        if (guardWrite) {
          const current = await this.leafSource(id).catch(
            (): undefined => undefined,
          );
          if (current === undefined || !sameLeaf(deletion.source, current))
            throw new McpRemovalRefusedError('state_changed');
        }
        throwIfCancelled(signal);
        if (deletion.source !== null) {
          try {
            await fs.unlink(targetPath);
          } catch (error) {
            if (!isAbsentError(error)) throw error;
          }
        }
        definitionGone = true;
        if (index.index.servers.some((row) => row.id === id)) {
          const filteredIndexText = serializeIndexOutput({
            ...index.raw,
            servers: index.index.servers.filter((row) => row.id !== id),
          });
          await this.writeTextAtomic(this.indexPath, filteredIndexText);
        }
      };
      return guardWrite ? guardWrite(write) : write();
    };
    try {
      throwIfCancelled(signal);
      await this.withServerMutation(id, async () => {
        throwIfCancelled(signal);
        try {
          await this.withDiskMutation(async () => {
            throwIfCancelled(signal);
            await this.recoverPublication().catch((error: unknown): never => {
              throw asRemovalRefusal(error);
            });
            let removed = false;
            try {
              await (scopeGate ? scopeGate(remove) : remove());
              removed = true;
            } finally {
              if (removed || definitionGone) await this.dropSecrets(id);
            }
          });
        } finally {
          if (definitionGone && clearSignIns)
            await clearSignIns(deletedConfigIds).catch(() => undefined);
        }
      });
    } catch (error) {
      if (
        definitionGone ||
        error instanceof McpRemovalRefusedError ||
        error instanceof CanopyOperationError
      )
        throw error;
      throw new McpServerUnlinkError(error);
    }
  }
}
