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
  McpServerScope,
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
  mcpServerSecretsDocumentBytes,
  mcpServerSecretsEncodedEntryBytes,
  mcpServerSecretsEntry,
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

/**
 * A delete failed before its definition was gone (the unlink itself or an
 * earlier step), so nothing was removed: not even the index row (CAN-10242).
 */
export class McpServerUnlinkError extends Error {
  // `declare`: only some programs' libs give Error a `cause`.
  declare readonly cause?: unknown;

  constructor(cause: unknown) {
    super("Couldn't delete this MCP server's definition.");
    this.name = 'McpServerUnlinkError';
    this.cause = cause;
  }
}

/**
 * A value read whose vault document could not be read (CAN-10581 M-1b). It
 * has no cause: the vault's failure stays in the vault.
 */
export class McpServerSecretsUnavailableError extends Error {
  constructor() {
    super('MCP server secrets are unavailable.');
    this.name = 'McpServerSecretsUnavailableError';
  }
}

/**
 * A toggle that failed once its writes began: the definition or the index
 * may have changed, so it is not a rejection (CAN-10242).
 */
export class McpPublicationUncertainError extends Error {
  // `declare`: only some programs' libs give Error a `cause`.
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

/** Whether a catalog's entry for `curatedKey` needs provider OAuth; undefined without one. */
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

/** `document` without the entries of servers whose file `names` lacks. */
function withListedMcpServerSecrets(
  document: McpServerSecretsDocument,
  names: readonly string[],
): McpServerSecretsDocument {
  const listed = new Set(names);
  return {
    version: 1,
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

function isMcpServerScope(value: unknown): value is McpServerScope {
  return value === 'device' || value === 'account';
}

function isMcpHttpAuthHandler(value: unknown): value is McpHttpAuthHandler {
  return value === 'canopy' || value === 'provider' || value === 'account';
}

/**
 * One stored row as a `presentation` index lists it (CAN-10371): a row whose
 * core fields and configs are valid is kept, without only its invalid
 * optional fields; any other row is left out.
 */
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

/**
 * Every stored row's routing fields, read as main read them before the
 * daemon served the index: any object row with a string id, in file order,
 * each field kept only when valid. An id no server file can have is left
 * out, as {@link toProtocolIndexEntry} leaves it out: nothing routes it.
 */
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

/**
 * The presentation read behind `index.list` when the index can't be
 * classified (CAN-10371). Only an unreadable file or invalid JSON is
 * `unusable`, matching what Remote Control's list refused before it moved
 * to the daemon; any parsed document is `presentation`, listing each row
 * {@link salvageIndexEntry} keeps (a version other than 1 lists none). A
 * document with a `servers` array also carries every row's routing fields,
 * so a row left out still routes as it did.
 */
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

/**
 * Leaves out rows whose server file is gone (`mcpIndexRowHasDefinition`);
 * `null` names (a directory that can't be listed) keep every row.
 */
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

// Each retry needs another publication to cross the two reads.
const INDEX_LISTING_READ_ATTEMPTS = 3;

/**
 * The device index as `index.list` lists it, read-only: no lock, journal
 * recovery or URL backfill. The daemon's plugin catalog reads it so its
 * picker classifies, projects and refuses an `unusable` index exactly as
 * main's catalog over `index.list` does (CAN-10371).
 *
 * The index and the directory are two reads. When a row is left out for a
 * missing file and `index.json` changed in between, a save and a delete may
 * have paired one index with another state's files, so it reads both again;
 * past the retries it lists the last pair.
 */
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

// An id no server file can have has nothing to backfill from; naming its
// path would fail the whole list (CAN-10371).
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

/** Name and description bounds a save applies (`McpServerIndexEntrySchema`). */
const INDEX_REPLY_NAME_MAX = 512;
const INDEX_REPLY_DESCRIPTION_MAX = 16_384;

/**
 * The reply carries every value the stored index holds (CAN-10371), except a
 * row whose id no server file can have (empty or over 256), which is left
 * out so it can't fail the whole list. Names and descriptions are truncated
 * to the save bounds, as `get` does.
 */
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

// Outside the `.index.json.` temporary-file prefix and the server-file pattern.
const PUBLICATION_JOURNAL_FILE = '.index-publication.json';

/** The intent of a definition-and-index publication; holds no secrets. */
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

/**
 * Wraps a delete's writes (CAN-10242): it checks scope the gate itself does
 * not hold, then runs `write`, and holds that scope until `write` settles,
 * so the check and the writes form one critical section. A throw before
 * `write` refuses with nothing written.
 */
export type McpDeleteWriteGuard = (write: () => Promise<void>) => Promise<void>;

/**
 * Runs `commit` only while a delete's admitted scope holds (CAN-10242), with
 * nothing able to change that scope until `commit` settles. When the scope
 * no longer holds it throws `McpRemovalRefusedError('scope_changed')`
 * without running `commit`. Other scope goes to `commit` as its write
 * guard, which `commit` runs its writes in after its last read (or runs
 * empty when it has nothing to write). Inside the guard, `commit` checks the
 * definition's identity again and refuses `state_changed` if it moved.
 */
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
  /**
   * The removal evidence store (CAN-10223). Without it, inspection and
   * forced removal refuse; the other operations are unaffected.
   */
  readonly removalEvidence?: McpRemovalEvidenceHost;
  /**
   * Failures that never fail the caller: journal writes and removal, and
   * recovery during `index.list` or before a removal turn.
   */
  readonly warn?: (message: string, error: unknown) => void;
  /**
   * The curated catalog's freshness-aware listing (a fresh cache, else
   * Cloud, else the last cached copy), as main's in-process writer read it.
   * Without it the provider-auth policy reads only the cached copy.
   */
  readonly listCuratedCatalog?: () => Promise<{
    readonly servers: readonly unknown[];
  }>;
  /**
   * The `mcp-server` vault document (CAN-10581 M-1b), kept in step with the
   * server files in their disk turns. Without it nothing is kept, and value
   * reads read the files alone.
   */
  readonly secrets?: McpServerSecretsStore;
}

/** The vault document as a disk turn read it; `unavailable` when it couldn't be. */
type SecretsRead = McpServerSecretsDocument | 'unavailable';

const EMPTY_SECRETS_DOCUMENT: McpServerSecretsDocument = Object.freeze({
  version: 1,
  servers: Object.freeze({}),
});

// CAN-10581 M-1b: the files keep every value, so an empty slot was cleared
// and the document never fills it. M-1d switches to 'stripped' with the strip.
const EMPTY_FILE_SLOTS: 'cleared' | 'stripped' = 'cleared';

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

  /** This process's turn only; a write also needs `withProcessLock`. */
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

  /*
   * The vault document (CAN-10581 M-1b). Each call runs in its caller's disk
   * turn, so it pairs with the server files that turn reads and writes. The
   * files keep their plaintext until M-1d, so a document that can't be read
   * or written never fails a save, delete or removal: the failure is logged,
   * the document is left as it was, and a later turn folds the files back in.
   */

  private async readSecrets(
    store: McpServerSecretsStore,
  ): Promise<SecretsRead> {
    try {
      return (await store.read()) ?? EMPTY_SECRETS_DOCUMENT;
    } catch {
      return 'unavailable';
    }
  }

  /**
   * The one rule for a server's entry: it becomes `server`'s non-empty
   * values, or is dropped when `server` is undefined, and is written only
   * when that differs from what `held` holds. Never throws.
   */
  private syncSecrets(
    store: McpServerSecretsStore,
    held: SecretsRead,
    id: string,
    server: McpServerData | undefined,
  ): Promise<void> {
    return this.syncSecretsOf(store, held, [[id, server]]);
  }

  /**
   * {@link syncSecrets} for several servers, in one write at most. Entries
   * that shrink or leave are applied first, so the bound never holds them
   * back; a growing entry it has no room left for is skipped with a warning,
   * as its own write would have been refused.
   */
  private async syncSecretsOf(
    store: McpServerSecretsStore,
    held: SecretsRead,
    servers: readonly (readonly [string, McpServerData | undefined])[],
  ): Promise<void> {
    // Never replaced unread: the document holds every other server's values.
    if (held === 'unavailable') {
      this.warn(
        'MCP server secrets were not updated: the vault document could not be read',
        undefined,
      );
      return;
    }
    try {
      const growing: {
        id: string;
        slots: McpServerSecretsEntrySlots;
        bytes: number;
        heldBytes: number;
      }[] = [];
      let next = held;
      for (const [id, server] of servers) {
        let slots: McpServerSecretsEntrySlots | undefined;
        let bytes = 0;
        if (server !== undefined) {
          const entry = mcpServerSecretsEntry(
            id,
            mergeMcpServerSecrets(id, server, held, EMPTY_FILE_SLOTS),
            store.maxBytes,
          );
          if (entry === undefined) {
            this.warn(
              'MCP server secrets could not be written to the vault',
              undefined,
            );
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
          // A new entry adds a comma unless it is the first.
          const grows =
            bytes - heldBytes + (heldBytes === 0 && entries > 0 ? 1 : 0);
          if (size + grows > store.maxBytes) {
            this.warn(
              'MCP server secrets could not be written to the vault',
              undefined,
            );
            continue;
          }
          size += grows;
          if (heldBytes === 0) entries += 1;
          next = withMcpServerSecrets(next, id, slots);
        }
      }
      if (next !== held) await store.write(next);
    } catch (error) {
      this.warn('MCP server secrets could not be written to the vault', error);
    }
  }

  /**
   * The document a value read merges in, or undefined when the files serve
   * alone. Never folds anything in.
   */
  private async readSecretsForValues(
    store: McpServerSecretsStore,
  ): Promise<McpServerSecretsDocument | undefined> {
    const held = await this.readSecrets(store);
    if (held !== 'unavailable') return held;
    // CAN-10581 M-1c-1 (tier 2: refuse nothing that used to work): until the
    // strip the files hold every value, which is the merged read anyway.
    // M-1d's flip to 'stripped' refuses here; delete this fallback with it.
    if (EMPTY_FILE_SLOTS === 'stripped')
      throw new McpServerSecretsUnavailableError();
    this.warn(
      'MCP server secrets were read from the server files: the vault document could not be read',
      undefined,
    );
    return undefined;
  }

  /** The import's write: `next` when it differs from `current`; never throws. */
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

  /** Unlocked: whether any server file may exist; a failed listing may. */
  private async mayHoldServerFiles(): Promise<boolean> {
    try {
      return (await fs.readdir(this.dir)).some(isServerFileName);
    } catch (error) {
      return !isAbsentError(error);
    }
  }

  /** Drops a server's entry once its definition left its live path. */
  private async dropSecrets(id: string): Promise<void> {
    const store = this.secrets;
    if (!store) return;
    await this.syncSecrets(store, await this.readSecrets(store), id, undefined);
  }

  /**
   * Folds every server file into the vault document in one disk turn: the
   * first import, and the re-import of values main's fallback writers and
   * older builds left only in a file. Each server's entry becomes its file's
   * non-empty values, so a value cleared in the file leaves it too (M-1b);
   * an entry whose server file is gone is dropped, even when an entry over
   * the document's bound stops the fold; a damaged file keeps its entry. It
   * queues in this process at once, so a value read issued after
   * it waits for it. With nothing to fold in or drop, or a document it can't
   * read, it takes no process lock, so a start with no MCP servers leaves no
   * lock files. An abort stops it between file reads and before its write,
   * which then writes nothing.
   */
  async importSecrets(signal?: AbortSignal): Promise<void> {
    const store = this.secrets;
    if (!store || signal?.aborted) return;
    await this.withDiskQueue(async () => {
      if (signal?.aborted) return;
      const held = await this.readSecrets(store);
      // Quiet: the vault reports its own state, and every start would log.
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
    await this.recoverPublication().catch((error: unknown): void => {
      this.warn('MCP publication recovery failed', error);
    });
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
    // Never replaced unread: the document holds every other server's values.
    if (current === 'unavailable') {
      this.warn(
        'MCP server secrets were not updated: the vault document could not be read',
        undefined,
      );
      return;
    }
    // One pass, one file at a time: each entry is built against what is left
    // of the bound, so past it the write would be refused anyway and the
    // scan stops before holding or encoding any more.
    const servers: [string, McpServerSecretsEntrySlots][] = [];
    let bytes = MCP_SERVER_SECRETS_DOCUMENT_BASE_BYTES;
    for (const name of names) {
      // Shutdown may dispose the vault: stop between reads, writing nothing.
      if (signal?.aborted) return;
      const id = /^server-(.+)\.json$/.exec(name)?.[1];
      if (
        id === undefined ||
        id.length > 256 ||
        !SAFE_MCP_SERVER_ID_RE.test(id)
      )
        continue;
      // A FIFO would block the read with the lock held: count it as damaged.
      const read = await this.readRegularFile(this.serverPath(id), true);
      const server =
        read === 'irregular' ? undefined : classifyServerDocument(read, id);
      // The comma before every entry but the first.
      const budget = store.maxBytes - bytes - (servers.length > 0 ? 1 : 0);
      let slots: McpServerSecretsEntrySlots | undefined;
      let entryBytes: number | undefined;
      if (server?.kind === 'valid') {
        const entry = mcpServerSecretsEntry(
          id,
          mergeMcpServerSecrets(
            id,
            server.value.file.server,
            current,
            EMPTY_FILE_SLOTS,
          ),
          budget,
        );
        slots = entry?.slots;
        entryBytes = entry?.bytes;
      } else {
        // A damaged file keeps its entry.
        slots = heldMcpServerSecrets(current, id);
        if (slots === undefined) continue;
        entryBytes = mcpServerSecretsHeldEntryBytes(id, slots, budget);
      }
      if (slots === undefined || entryBytes === undefined) {
        this.warn(
          'MCP server secrets were not imported: they exceed the vault document bound',
          undefined,
        );
        // Nothing is folded in, but a deleted server's values still leave.
        if (signal?.aborted) return;
        await this.writeSecrets(
          store,
          current,
          withListedMcpServerSecrets(current, names),
        );
        return;
      }
      // An entry with no value is dropped, not held.
      if (entryBytes === 0) continue;
      bytes += entryBytes + (servers.length > 0 ? 1 : 0);
      servers.push([id, slots]);
    }
    if (signal?.aborted) return;
    // An entry whose server file is gone is never carried over.
    await this.writeSecrets(store, current, {
      version: 1,
      servers: Object.fromEntries(servers),
    });
  }

  /**
   * Server `id` as execution reads its values (CAN-10581 M-1b): the strict
   * file read under the disk lock, merged with the vault document. Undefined
   * when the file is absent or no file can have that id; a damaged file
   * throws as `readServerForMutation` does. Until the strip (M-1d), a
   * document that can't be read serves the file and warns. Structure reads
   * (`readServerRaw`, `loadServerView`, the index list) never read the vault.
   */
  async readServerWithSecrets(
    id: string,
  ): Promise<McpServerFileDocument | undefined> {
    return (await this.readServersWithSecrets([id])).get(id);
  }

  /**
   * {@link readServerWithSecrets} for every id in one disk turn, which reads
   * the vault document once (CAN-10581 M-1c-1). One damaged file throws for
   * the whole read. An abort throws as the turn starts, between file reads
   * and before the fold-in, which then writes nothing.
   */
  readServersWithSecrets(
    ids: Iterable<string>,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, McpServerFileDocument | undefined>> {
    const read = new Map<string, McpServerFileDocument | undefined>();
    const readable: string[] = [];
    for (const id of new Set(ids)) {
      read.set(id, undefined);
      if (id.length <= 256 && SAFE_MCP_SERVER_ID_RE.test(id)) readable.push(id);
    }
    if (readable.length === 0) return Promise.resolve(read);
    return this.withDiskMutation(async () => {
      const files: [string, McpServerFileDocument][] = [];
      for (const id of readable) {
        signal?.throwIfAborted();
        // A FIFO would block the read with the disk turn held: it is damaged.
        const file = requireMutableState(
          'server',
          classifyServerDocument(
            await this.readRecoveryTarget('server', this.serverPath(id)),
            id,
          ),
        )?.file;
        if (file !== undefined) files.push([id, file]);
      }
      const store = this.secrets;
      const secrets =
        files.length > 0 && store
          ? await this.readSecretsForValues(store)
          : undefined;
      signal?.throwIfAborted();
      if (store && secrets !== undefined)
        // Each entry follows the file this turn read, so a value a fallback
        // writer or an older build left only in a file is folded in now.
        // Daemon maintenance from the on-disk files, not the caller's write,
        // so the caller's lease does not fence it; it only warns on failure.
        await this.syncSecretsOf(
          store,
          secrets,
          files.map(([id, file]) => [id, file.server] as const),
        );
      for (const [id, file] of files)
        read.set(
          id,
          secrets === undefined
            ? file
            : {
                ...file,
                server: mergeMcpServerSecrets(
                  id,
                  file.server,
                  secrets,
                  EMPTY_FILE_SLOTS,
                ),
              },
        );
      return read;
    });
  }

  /**
   * The vault document the probes build requests from (CAN-10581 M-1c-1),
   * read once, as a merge for server files as `readServerRaw` reads them.
   * Read those files after this settles: the read may wait behind a save,
   * and a file read before it can be the structure that save replaced.
   * Read-only: nothing is folded into the document. An abort rejects at
   * once, even while the read waits for its turn.
   */
  async readRawSecretsMerger(
    signal?: AbortSignal,
  ): Promise<(id: string, server: McpServerData) => McpServerData> {
    const held = await this.readSecretsForProbes(signal);
    return (id, server) =>
      held === undefined
        ? server
        : mergeMcpServerSecrets(id, server, held, EMPTY_FILE_SLOTS);
  }

  /**
   * The document the probes merge in, read in this process's disk turn.
   * Their files are read outside it, as `readServerRaw` always was: one that
   * blocks (a FIFO) must not hold up every save behind it.
   */
  private readSecretsForProbes(
    signal: AbortSignal | undefined,
  ): Promise<McpServerSecretsDocument | undefined> {
    const store = this.secrets;
    if (!store) return Promise.resolve(undefined);
    if (!signal)
      return this.withDiskQueue(() => this.readSecretsForValues(store));
    if (signal.aborted) return Promise.reject(abortReasonOf(signal));
    // An abandoned turn still runs in order; one that starts aborted skips it.
    const read = this.withDiskQueue(() =>
      signal.aborted
        ? Promise.reject(abortReasonOf(signal))
        : this.readSecretsForValues(store),
    );
    return new Promise((resolve, reject) => {
      const abandon = (): void => reject(abortReasonOf(signal));
      signal.addEventListener('abort', abandon, { once: true });
      void read
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', abandon));
    });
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

  /*
   * Forced removal (CAN-10223). Every step below is one locked disk turn of
   * this instance (the W5 lock on index.json), the same lock save and delete
   * take, so a forced removal never interleaves with another writer of these
   * files. The caller holds `withServerMutation(id)` across the steps; none
   * of them takes it again (it is not reentrant). Each turn first runs the
   * publication recovery, so a roll-forward after the inspection is seen by
   * the pin check (state_changed), never slipped in after it.
   */

  // Caught, not thrown: a failed recovery leaves both files and the journal
  // as they were, so the pins stay stable and a damaged index still
  // quarantines (q-11).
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

  /** Read-only receipt hints for candidates; lockless, never authority. */
  listRemovalReceipts(): Promise<McpRemovalReceipt[]> {
    const host = this.removalEvidence;
    if (!host)
      return Promise.reject(
        new Error('Device MCP removal repair is unavailable.'),
      );
    return new McpConfigRemovalEvidence(host).listReceipts();
  }

  /**
   * Exact documents, the server's durable recoveries and a pin over both
   * documents and the leaf identity, all read in one locked turn after the
   * publication recovery. It never repairs a receipt or infers custody.
   */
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
        // A concurrent rename must not look like a confirmed custody stage.
        // Only durable receipt fields attest to progress, never file presence.
        if (JSON.stringify(leaf) !== JSON.stringify(await host.source(id)))
          throw new McpRemovalEvidenceError('source_changed');
        return { ...documents, recoveries };
      }),
    );
  }

  /**
   * Recomputes the inspection pin from the current bytes under the lock and
   * creates the private receipt. Refuses a changed state and a server whose
   * earlier removal has not completed.
   */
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

  /** Read-only incarnation fence before a pending uninstall pointer is bound. */
  validateRemovalCustody(
    id: string,
    recoveryId: string,
  ): Promise<McpRemovalReceipt> {
    return this.withRemovalTurn((evidence) =>
      evidence.validateCustody(id, recoveryId),
    );
  }

  /**
   * The commit: the definition leaves its live path for the private slot,
   * and its vault entry is dropped in the same turn (CAN-10581).
   */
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

  /** Records that the credential owner cleared the server's sign-ins. */
  confirmRemovalCredentials(
    id: string,
    recoveryId: string,
  ): Promise<McpRemovalReceipt> {
    return this.withRemovalTurn((evidence) =>
      evidence.confirmCredentials(id, recoveryId),
    );
  }

  /**
   * Removes only the target's row from a valid index, keeping every other
   * row and its unknown fields. A damaged, unsupported or unreadable index
   * is never rebuilt or reset: the receipt records `unresolved` and the
   * index bytes stay as they were (Mike q-11(a)).
   */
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

  /**
   * Publishes a definition change and its index row together. Committing the
   * definition is the commit point; if the index write never lands, the next
   * disk turn rolls it forward from the journal. Callers hold the disk turn
   * and run `recoverPublication` before reading the state they publish from.
   */
  private async publishWithIndex(
    journal: PublicationJournal,
    commitDefinition: () => Promise<void>,
    indexText: string,
  ): Promise<void> {
    await this.writeJournal(journal);
    // A failure here keeps the journal: a rename can report failure after it
    // took effect, so recovery's digest check decides.
    await commitDefinition();
    await this.writeTextAtomic(this.indexPath, indexText);
    await this.removeJournal();
  }

  private async writeJournal(journal: PublicationJournal): Promise<void> {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      // In place, not renamed: a torn journal predates every target rename.
      // Exclusive create never opens what recovery couldn't remove (a link,
      // FIFO or stale journal); O_NOFOLLOW is a no-op on Windows.
      await retryTransientFs(() =>
        fs.writeFile(this.journalPath, JSON.stringify(journal), {
          encoding: 'utf8',
          mode: 0o600,
          flag: 'wx',
        }),
      );
    } catch (error) {
      // Publishing without restart recovery is the previous behaviour;
      // refusing the save would not be.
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

  /**
   * Rolls an interrupted publication forward, never back. Throws, keeping the
   * journal, when the state needed to decide can't be read or written.
   */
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
      // Otherwise it failed before the commit point or another writer has
      // replaced the definition since; either way the index already agrees.
    }
    await this.removeJournal();
  }

  // A link to the journal isn't ours: it is written by exclusive create.
  private readJournal(): Promise<DocumentRead | 'irregular'> {
    return this.readRegularFile(this.journalPath, false);
  }

  // Anything but a regular file is unreadable and keeps the journal. Links
  // are followed, as every other read of these files does; the rename that
  // publishes them replaces the link.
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

  // Never refuses: a leftover that can't be removed only costs recovery.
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

  // A FIFO would block the read, and with it daemon startup. A swap after the
  // stat is not guarded: these files share index.json's trust boundary, which
  // is read the same way. A recovery that can't read refuses every mutation,
  // so ride out the sharing violations Windows scanners cause.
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
    // No "already published" shortcut: an index-only writer can copy the
    // definition's updatedAt onto a row that still has old routing fields.
    // The overlay is idempotent, so a fully published row writes nothing.
    const text = serializeIndexOutput(overlayIndexEntry(indexDoc, entry));
    if (indexDoc && text === JSON.stringify(indexDoc.raw, null, 2)) return;
    await this.writeTextAtomic(this.indexPath, text);
  }

  /**
   * Startup reconciliation. Costs one `lstat` and creates nothing when no
   * publication is pending. Once aborted it leaves the disk untouched; a
   * recovery already past the abort check finishes inside its disk turn.
   */
  async recoverPendingPublication(signal?: AbortSignal): Promise<void> {
    try {
      await fs.lstat(this.journalPath);
    } catch (error) {
      if (isAbsentError(error)) return;
    }
    if (signal?.aborted) return;
    await this.withDiskMutation(async () => {
      // The wait for the lock can outlast a cancelled startup.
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

  readDefaultHttpAuthHandler(): Promise<McpHttpAuthHandler> {
    return readMcpDefaultHttpAuthHandler(this.dataRoot);
  }

  /**
   * The current catalog a legacy curated definition (no stored provider-auth
   * flag) takes its requirement from, through the freshness-aware listing.
   * Undefined when the definition needs none or no listing is wired. It may
   * wait on Cloud, so callers run it outside the disk lock.
   */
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

  /**
   * A curated key's provider-auth requirement. A listing decides alone, as
   * main's writer read it: a key it omits has none, even if a cache write
   * failed and the file on disk still names it. Only without a listing is
   * the cached copy read. Undefined when neither names the key.
   */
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

  /**
   * One server's routing fields, projected as `index.list` hands them to
   * Electron main (CAN-10372): every stored row's {@link lenientRoutingRows},
   * first row with the id, so a row too damaged to list still routes as an
   * account row here exactly as it does in main, and an account probe never
   * falls back to the raw definition. A valid index yields the same fields as
   * its listed rows; an unreadable or unparseable one yields none, as main's
   * `unknown` lookup routes with no binding. Only the account-bound probe
   * route reads this; tools-cache and detection reads keep the validated
   * {@link readAccountIndexEntry}.
   */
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
   * Strict current index state, read under the disk lock: `undefined` only
   * when the file is absent; a malformed file or duplicate server ids throw
   * `McpConfigStateError`.
   */
  readIndexForMutation(): Promise<McpServersIndexDocument | undefined> {
    return this.withDiskMutation(
      async () =>
        requireMutableState(
          'index',
          classifyIndexDocument(await this.readDoc(this.indexPath)),
        )?.index,
    );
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

  /**
   * The redacted view of {@link readServerForMutation}'s strict read, the
   * projection `loadServerView` serves main, so a materialization main
   * describes from `get` agrees with the daemon's (CAN-10797).
   */
  async readServerViewForMutation(
    id: string,
  ): Promise<CatalogMcpServerFileView | undefined> {
    const file = await this.readServerForMutation(id);
    return file === undefined ? undefined : projectMcpServerFileView(file);
  }

  async loadServerView(id: string): Promise<CatalogMcpServerFileView> {
    return projectMcpServerFileView(await this.readServerRaw(id));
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

  /**
   * `index.list` without the disk lock when there is nothing to recover or
   * write (CAN-10371): the OS lock costs milliseconds per call, and the list
   * sits on the chat-send path. Writers publish by atomic rename, so this
   * reads a whole file, as `get` does. A pending journal, a row to backfill
   * or an index that doesn't classify returns `undefined` for the locked
   * path, which recovers, writes or presents it as before.
   *
   * The index and the definition listing are two reads. A row left out for
   * a missing file is trusted only when no publication crossed them (the
   * journal is still absent and `index.json` is unchanged); otherwise a save
   * and a delete in between could pair one index with another state's files
   * and list a catalog that never existed. A listing that leaves nothing out
   * answers the index as read, which is a published state.
   */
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
        // The list must keep working; a failed recovery keeps its journal.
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

  /**
   * The save policy that needs no disk state: curated metadata and its
   * provider-auth requirement, and the default HTTP auth handler. `catalog`
   * is `currentCuratedCatalog`'s listing, read before any disk turn.
   */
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

  /**
   * The validated server file and index row a save publishes, from the state
   * read in the caller's disk turn. `preserveStoredDefinitionTimestamps`
   * keeps the stored `updatedAt` (a no-op toggle republishes only the row).
   */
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
    options: { readonly preserveStoredDefinitionTimestamps?: boolean },
  ): {
    output: ReturnType<typeof serializeServerOutput>;
    entry: McpServerIndexEntry;
    indexText: string;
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
        overlayServerDocument(current?.raw, resolvedServer),
        id,
      ),
      entry,
      indexText: serializeIndexOutput(overlayIndexEntry(indexDoc, entry)),
    };
  }

  /**
   * Turns one stored config on or off in one locked turn (CAN-10242), with
   * the save's validation. When the config already has that state only the
   * index row is republished, keeping the stored timestamps, as main's
   * in-process toggle did.
   */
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
      // Read unlocked, only to pick the catalog: the turn below re-reads it.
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
          { preserveStoredDefinitionTimestamps: !changed },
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

  /** The live definition's `lstat` identity: null when absent, refused when not a single-link file. */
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

  /**
   * The live definition's identity, refusing `source_changed` when it fails
   * `precondition`. Anything at the definition's path answers `absentOnly`
   * before any other refusal, as main's absent reconcile answered "not absent".
   */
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

  /**
   * What a delete of `id` would remove, read in the caller's disk turn after
   * the publication recovery: the same refusals as main's removal plan.
   * Null `index` means no index exists (and no definition may, unless
   * `absentOnly`: with the definition gone there is no row to drop, as
   * main's absent reconcile answered). A precondition the live definition
   * fails answers `source_changed` before any other refusal.
   */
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
    // Before the config-ID checks: a replacement with other config IDs is a
    // changed definition, not a damaged one.
    const source = await this.preconditionSource(id, precondition);
    const serverDoc = await this.readDoc(this.serverPath(id));
    // Read under the scope gate and the disk lock: a FIFO must not block them.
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
    // Main's absent reconcile dropped a stale row whatever its config IDs
    // (a legacy `Default` included).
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
    // A rename between the reads must not pass as the identity read first.
    if (!sameLeaf(source, await this.leafSource(id)))
      throw new McpRemovalRefusedError('state_changed');
    return { source, serverDigest, index: index.value };
  }

  /** Read-only: the identity a delete would remove now (CAN-10242). */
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
        // Recovery is the plan's only write.
        throwIfCancelled(signal);
        // A recovery state error stays one: the plan reports stateUnusable.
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
      // Outside the disk lock: it may wait on Cloud. Only the definition's
      // type and curated metadata pick it, never a secret; an invalid one
      // throws again, in order, from the policy below.
      const catalog = await this.currentCuratedCatalog(sent.definition).catch(
        (): undefined => undefined,
      );

      if (signal?.aborted) throw new Error('Operation cancelled');
      return this.withDiskMutation(async () => {
        if (signal?.aborted) throw new Error('Operation cancelled');
        await this.recoverPublication();
        // Losing the lease during recovery aborts; it must not publish.
        if (signal?.aborted) throw new Error('Operation cancelled');
        const indexDoc = await this.readMutableIndex(id);
        const current = requireMutableState(
          'server',
          classifyServerDocument(await this.readDoc(this.serverPath(id)), id),
        );
        const stored = params.definition.id ? current?.file.server : undefined;
        // CAN-10581: references resolve in this turn against the file merged
        // with the vault document, so they pair with what is published.
        const store = this.secrets;
        const secrets = store ? await this.readSecrets(store) : undefined;
        const resolved = resolveMcpServerSecretInputs(
          id,
          sender === 'controller'
            ? mergeMcpControllerServerUrls(sent, stored)
            : sent,
          stored && secrets !== undefined && secrets !== 'unavailable'
            ? mergeMcpServerSecrets(id, stored, secrets, EMPTY_FILE_SLOTS)
            : stored,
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
          {},
        );
        // The vault read and the policy lookup await, so a lease lost there
        // must stop the save here. Once the first write starts, it publishes.
        throwIfCancelled(signal);
        await this.publishWithIndex(
          {
            version: 1,
            op: 'save',
            serverId: id,
            definitionSha256: sha256(publication.output.text),
            indexEntry: publication.entry,
          },
          () =>
            this.writeTextAtomic(this.serverPath(id), publication.output.text),
          publication.indexText,
        );
        // The file first, then the vault document, so a failed publication
        // writes no entry. Daemon maintenance from the published file, as on
        // a value read: the lease does not fence it, and it only warns. If
        // it is lost, the server's next value read or save, or the next
        // import, folds the file in. M-1d restores vault-first with the strip.
        if (store && secrets !== undefined)
          await this.syncSecrets(
            store,
            secrets,
            id,
            publication.output.file.server,
          );
        return publication.output.file;
      });
    });

    return projectMcpServerFileView(saved);
  }

  /**
   * Deletes the definition and its index row. Without a precondition it
   * deletes whatever is stored (the window's delete). `source` deletes only
   * the definition with that identity, or drops a leftover row when it is
   * already gone; `absentOnly` only drops a leftover row. A mismatch
   * refuses with `source_changed`. Like every locked turn, the delete first
   * rolls forward an interrupted save publication; that finishes another
   * writer's committed save, is not the delete's write, and stays whatever
   * the delete answers. `scopeGate`, when given, runs the checks and the
   * delete's writes in one gated step, only while the caller's scope holds,
   * and its write guard checks the rest and holds it through the writes;
   * otherwise it refuses with `scope_changed`. A refused delete, or one
   * cancelled before the unlink, removes and writes nothing of its own;
   * once the unlink starts, the index write runs even if the signal aborts.
   */
  async deleteServer(
    id: string,
    signal?: AbortSignal,
    precondition?: CatalogMcpServerDeletePrecondition,
    scopeGate?: McpDeleteScopeGate,
  ): Promise<void> {
    if (!id || !SAFE_MCP_SERVER_ID_RE.test(id) || id.length > 256) {
      throw new Error(`Invalid MCP server id: ${id}`);
    }
    const targetPath = this.serverPath(id);
    let definitionGone = false;
    const remove = async (guardWrite?: McpDeleteWriteGuard): Promise<void> => {
      throwIfCancelled(signal);
      const deletion = await this.readDeletion(id, precondition);
      if (deletion.index === null) {
        // Nothing to write, but the guard's check still decides the answer.
        await guardWrite?.(() => Promise.resolve());
        return;
      }
      const index = deletion.index;
      const latestServerDoc = await this.readDoc(targetPath);
      const latestSource = await this.leafSource(id);
      const afterDigest =
        'text' in latestServerDoc
          ? createHash('sha256').update(latestServerDoc.text).digest('hex')
          : null;
      // Identity too, so a byte-identical replacement is not removed in its
      // place. This narrows the race only: the unlink is by path.
      if (
        deletion.serverDigest !== afterDigest ||
        !sameLeaf(deletion.source, latestSource)
      ) {
        throw new McpRemovalRefusedError('state_changed');
      }
      const write = async (): Promise<void> => {
        // The guard's check may await (the owner check reads a manifest), so
        // the definition must still be the one read before it. Whatever now
        // stands there unreadable changed after those reads too.
        if (guardWrite) {
          const current = await this.leafSource(id).catch(
            (): undefined => undefined,
          );
          if (current === undefined || !sameLeaf(deletion.source, current))
            throw new McpRemovalRefusedError('state_changed');
        }
        // Nothing is awaited between this check and the delete's first write.
        throwIfCancelled(signal);
        // Not journaled: rolling a delete forward would drop the index row
        // main reads the OAuth config IDs from when it retries a failed
        // delete.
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
      // Checked before each queue too, so a cancelled delete never holds up
      // the disk queue every server shares.
      throwIfCancelled(signal);
      await this.withServerMutation(id, () => {
        throwIfCancelled(signal);
        return this.withDiskMutation(async () => {
          throwIfCancelled(signal);
          // The store's preamble, as in every locked turn: it finishes another
          // writer's committed save, so it stays whatever the delete answers.
          await this.recoverPublication().catch((error: unknown): never => {
            throw asRemovalRefusal(error);
          });
          // CAN-10581: no definition is left, so neither is its vault entry,
          // even when the index write after the unlink failed. After the
          // scope gate: only local vault I/O, and it never throws.
          let removed = false;
          try {
            await (scopeGate ? scopeGate(remove) : remove());
            removed = true;
          } finally {
            if (removed || definitionGone) await this.dropSecrets(id);
          }
        });
      });
    } catch (error) {
      // Only a failure once the definition is gone may read as "unlinked".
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
