import { createHash } from 'node:crypto';
import {
  VAULT_FAMILY_SEED_KEYS_MAX,
  VAULT_FAMILY_SEED_KEY_MAX_LENGTH,
} from '@canopy/protocol/canopy-core';
import {
  isTokenEndpointAuthMethod,
  type TokenEndpointAuthMethod,
} from '@canopy/mcp-oauth-core';
import { mcpOAuthTokenKey } from './subject';

export interface McpOAuthTokenRecord {
  readonly serverId: string;
  readonly configId: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly upstreamUrl?: string;
  readonly clientId?: string;
  readonly authorizationUrl?: string;
  readonly tokenUrl?: string;
  readonly tokenUrlRequiresPublicAddress?: boolean;
  readonly tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  readonly resource?: string;
  readonly tokenType: string;
  readonly scope?: string;
  readonly expiresAt?: string;
  readonly updatedAt: string;
  readonly lastError?: string;
}

export interface McpOAuthStoredTokenRecord extends McpOAuthTokenRecord {
  readonly revision: string;
}

export interface McpOAuthTokenTombstone {
  readonly tombstone: true;
  readonly at: string;
}

export type McpOAuthTokenEntry =
  | McpOAuthStoredTokenRecord
  | McpOAuthTokenTombstone;

export interface McpOAuthTokenDocument {
  readonly version: 1;
  readonly records: Readonly<Record<string, McpOAuthTokenEntry>>;
}

export const MCP_OAUTH_MISSING_REVISION = 'missing';

export function isMcpOAuthTokenTombstone(
  entry: McpOAuthTokenEntry | undefined,
): entry is McpOAuthTokenTombstone {
  return entry !== undefined && 'tombstone' in entry;
}

export function liveMcpOAuthTokenRecord(
  entry: McpOAuthTokenEntry | undefined,
): McpOAuthStoredTokenRecord | undefined {
  return entry === undefined || isMcpOAuthTokenTombstone(entry)
    ? undefined
    : entry;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isTokenRecordShape(
  value: Record<string, unknown>,
): value is Record<string, unknown> & McpOAuthTokenRecord {
  return (
    typeof value.serverId === 'string' &&
    typeof value.configId === 'string' &&
    typeof value.accessToken === 'string' &&
    optionalString(value.refreshToken) &&
    optionalString(value.upstreamUrl) &&
    optionalString(value.clientId) &&
    optionalString(value.authorizationUrl) &&
    optionalString(value.tokenUrl) &&
    (value.tokenUrlRequiresPublicAddress === undefined ||
      typeof value.tokenUrlRequiresPublicAddress === 'boolean') &&
    (value.tokenEndpointAuthMethod === undefined ||
      isTokenEndpointAuthMethod(value.tokenEndpointAuthMethod)) &&
    optionalString(value.resource) &&
    typeof value.tokenType === 'string' &&
    optionalString(value.scope) &&
    optionalString(value.expiresAt) &&
    typeof value.updatedAt === 'string' &&
    optionalString(value.lastError)
  );
}

function parseEntry(key: string, value: unknown): McpOAuthTokenEntry {
  if (!isPlainRecord(value)) throw new Error('Invalid MCP OAuth token record');
  if (value.tombstone === true) {
    if (typeof value.at !== 'string')
      throw new Error('Invalid MCP OAuth token record');
    return { tombstone: true, at: value.at };
  }
  if (
    !isTokenRecordShape(value) ||
    typeof value.revision !== 'string' ||
    value.revision === '' ||
    mcpOAuthTokenKey(value.serverId, value.configId) !== key
  )
    throw new Error('Invalid MCP OAuth token record');
  return { ...copyTokenRecord(value), revision: value.revision };
}

export function parseMcpOAuthTokenDocument(
  value: unknown,
): McpOAuthTokenDocument {
  if (
    !isPlainRecord(value) ||
    value.version !== 1 ||
    !isPlainRecord(value.records)
  )
    throw new Error('Invalid MCP OAuth token store');
  const records: Record<string, McpOAuthTokenEntry> = {};
  for (const [key, entry] of Object.entries(value.records))
    records[key] = parseEntry(key, entry);
  return { version: 1, records };
}

export function copyTokenRecord(
  record: McpOAuthTokenRecord,
): McpOAuthTokenRecord {
  const copy: {
    -readonly [K in keyof McpOAuthTokenRecord]: McpOAuthTokenRecord[K];
  } = {
    serverId: record.serverId,
    configId: record.configId,
    accessToken: record.accessToken,
    tokenType: record.tokenType,
    updatedAt: record.updatedAt,
  };
  if (record.refreshToken !== undefined)
    copy.refreshToken = record.refreshToken;
  if (record.upstreamUrl !== undefined) copy.upstreamUrl = record.upstreamUrl;
  if (record.clientId !== undefined) copy.clientId = record.clientId;
  if (record.authorizationUrl !== undefined)
    copy.authorizationUrl = record.authorizationUrl;
  if (record.tokenUrl !== undefined) copy.tokenUrl = record.tokenUrl;
  if (record.tokenUrlRequiresPublicAddress !== undefined)
    copy.tokenUrlRequiresPublicAddress = record.tokenUrlRequiresPublicAddress;
  if (record.tokenEndpointAuthMethod !== undefined)
    copy.tokenEndpointAuthMethod = record.tokenEndpointAuthMethod;
  if (record.resource !== undefined) copy.resource = record.resource;
  if (record.scope !== undefined) copy.scope = record.scope;
  if (record.expiresAt !== undefined) copy.expiresAt = record.expiresAt;
  if (record.lastError !== undefined) copy.lastError = record.lastError;
  return copy;
}

export function mcpOAuthGrantIdentity(
  record: McpOAuthTokenRecord | undefined,
): string {
  if (!record) return MCP_OAUTH_MISSING_REVISION;
  return createHash('sha256')
    .update(
      JSON.stringify([
        record.serverId,
        record.configId,
        record.accessToken,
        record.refreshToken,
        record.upstreamUrl,
        record.clientId,
        record.authorizationUrl,
        record.tokenUrl,
        record.tokenUrlRequiresPublicAddress,
        record.tokenEndpointAuthMethod,
        record.resource,
        record.tokenType,
        record.scope,
      ]),
    )
    .digest('hex');
}

export function mcpOAuthAccessTokenSha256(accessToken: string): string {
  return createHash('sha256').update(accessToken, 'utf8').digest('hex');
}

function entryTime(entry: McpOAuthTokenEntry | McpOAuthTokenRecord): number {
  const value = 'tombstone' in entry ? entry.at : entry.updatedAt;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

export function mcpOAuthEntrySupersedes(
  candidate: McpOAuthTokenEntry | McpOAuthTokenRecord,
  existing: McpOAuthTokenEntry | undefined,
): boolean {
  return existing === undefined || entryTime(candidate) > entryTime(existing);
}

export function mcpOAuthTokenFileHeld(
  bytes: Uint8Array,
  document: McpOAuthTokenDocument | null,
): boolean {
  let file: unknown;
  try {
    file = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return false;
  }
  if (
    !isPlainRecord(file) ||
    file.version !== 1 ||
    !isPlainRecord(file.records)
  )
    return false;
  return Object.entries(file.records).every(([key, record]) => {
    const held = document?.records[key];
    if (
      held === undefined ||
      !isPlainRecord(record) ||
      typeof record.updatedAt !== 'string'
    )
      return false;
    return entryTime(held) >= Date.parse(record.updatedAt);
  });
}

export function mcpOAuthTombstoneOver(
  entry: McpOAuthTokenEntry | undefined,
  now: Date,
): McpOAuthTokenTombstone {
  const at = entry ? Math.max(now.getTime(), entryTime(entry)) : now.getTime();
  return { tombstone: true, at: new Date(at).toISOString() };
}

export type McpOAuthTokenSeedEntry =
  | McpOAuthTokenRecord
  | McpOAuthTokenTombstone;

export function parseMcpOAuthTokenSeed(
  value: unknown,
): Readonly<Record<string, McpOAuthTokenSeedEntry>> {
  if (
    !isPlainRecord(value) ||
    value.version !== 1 ||
    !isPlainRecord(value.records)
  )
    throw new Error('Invalid MCP OAuth token seed');
  const entries = Object.entries(value.records);
  if (entries.length > VAULT_FAMILY_SEED_KEYS_MAX)
    throw new Error('Invalid MCP OAuth token seed');
  const records: Record<string, McpOAuthTokenSeedEntry> = {};
  for (const [key, entry] of entries) {
    if (
      !key.includes(':') ||
      key.length > VAULT_FAMILY_SEED_KEY_MAX_LENGTH ||
      !isPlainRecord(entry)
    )
      throw new Error('Invalid MCP OAuth token seed');
    if (entry.tombstone === true) {
      if (typeof entry.at !== 'string')
        throw new Error('Invalid MCP OAuth token seed');
      records[key] = { tombstone: true, at: entry.at };
      continue;
    }
    if (
      !isTokenRecordShape(entry) ||
      mcpOAuthTokenKey(entry.serverId, entry.configId) !== key
    )
      throw new Error('Invalid MCP OAuth token seed');
    records[key] = copyTokenRecord(entry);
  }
  return records;
}

export function mergeMcpOAuthTokenSeed(
  current: McpOAuthTokenDocument | null,
  seed: Readonly<Record<string, McpOAuthTokenSeedEntry>>,
  mintRevision: () => string,
): { document: McpOAuthTokenDocument; adopted: readonly string[] } {
  const records: Record<string, McpOAuthTokenEntry> = {
    ...(current?.records ?? {}),
  };
  const adopted: string[] = [];
  for (const [key, entry] of Object.entries(seed)) {
    if (
      !('tombstone' in entry) &&
      mcpOAuthTokenKey(entry.serverId, entry.configId) !== key
    )
      throw new Error('Invalid MCP OAuth token identity');
    if (!mcpOAuthEntrySupersedes(entry, records[key])) continue;
    records[key] =
      'tombstone' in entry
        ? { tombstone: true, at: entry.at }
        : { ...copyTokenRecord(entry), revision: mintRevision() };
    adopted.push(key);
  }
  return { document: { version: 1, records }, adopted };
}
