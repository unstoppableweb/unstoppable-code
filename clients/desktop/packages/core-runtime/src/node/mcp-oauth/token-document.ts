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

/** One config's sign-in, as Electron main's token store holds it (decrypted). */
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
  /** How the client authenticated at sign-in; absent on older records. */
  readonly tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  readonly resource?: string;
  readonly tokenType: string;
  readonly scope?: string;
  readonly expiresAt?: string;
  readonly updatedAt: string;
  readonly lastError?: string;
}

/** A record in the vault document: main's record plus a revision minted on every write. */
export interface McpOAuthStoredTokenRecord extends McpOAuthTokenRecord {
  /** Opaque and non-secret; changes on every committed write of this record. */
  readonly revision: string;
}

/** A cleared record. It keeps a later seed from restoring the sign-in. */
export interface McpOAuthTokenTombstone {
  readonly tombstone: true;
  readonly at: string;
}

export type McpOAuthTokenEntry =
  | McpOAuthStoredTokenRecord
  | McpOAuthTokenTombstone;

/**
 * The `mcp-oauth-tokens` vault document (r3 §2). Its codec and vault family
 * belong to CF-0a; this module only defines and validates the shape.
 */
export interface McpOAuthTokenDocument {
  readonly version: 1;
  readonly records: Readonly<Record<string, McpOAuthTokenEntry>>;
}

/** The revision a status read reports for a config with no record. */
export const MCP_OAUTH_MISSING_REVISION = 'missing';

export function isMcpOAuthTokenTombstone(
  entry: McpOAuthTokenEntry | undefined,
): entry is McpOAuthTokenTombstone {
  return entry !== undefined && 'tombstone' in entry;
}

/** The live record under a key, or undefined when absent or cleared. */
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

/**
 * Validates a decoded document strictly. The messages are fixed: a decoder
 * diagnostic could otherwise carry fragments of a token.
 */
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

/** The record's own fields, in main's order, with absent optionals left out. */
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

/**
 * What a grant is: who signed in, to which upstream and client, with which
 * tokens and scope. Expiry, errors and timestamps are not part of it, so a
 * recorded error or an invalidated access token leaves it unchanged while a
 * refresh or a new sign-in changes it (main's `credentialGrantIdentity`).
 * Computed in memory from the record, never stored, never sent.
 */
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

/** Lower-case hex SHA-256 of an access token, for stateless rejection. */
export function mcpOAuthAccessTokenSha256(accessToken: string): string {
  return createHash('sha256').update(accessToken, 'utf8').digest('hex');
}

function entryTime(entry: McpOAuthTokenEntry | McpOAuthTokenRecord): number {
  const value = 'tombstone' in entry ? entry.at : entry.updatedAt;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

/**
 * The newest-wins rule shared by the seed merge and alias adoption: true when
 * `candidate` is strictly later than `existing` (a tombstone counts with its
 * `at`). A tie, or an unparseable candidate time, keeps `existing`.
 */
export function mcpOAuthEntrySupersedes(
  candidate: McpOAuthTokenEntry | McpOAuthTokenRecord,
  existing: McpOAuthTokenEntry | undefined,
): boolean {
  return existing === undefined || entryTime(candidate) > entryTime(existing);
}

/**
 * The tombstone a clear writes over `entry`: at `now`, or at the entry's own
 * time when that is later (the clock stepped back), so the newest-wins seed
 * never prefers anything older than what the clear replaced.
 */
export function mcpOAuthTombstoneOver(
  entry: McpOAuthTokenEntry | undefined,
  now: Date,
): McpOAuthTokenTombstone {
  const at = entry ? Math.max(now.getTime(), entryTime(entry)) : now.getTime();
  return { tombstone: true, at: new Date(at).toISOString() };
}

/** A seed entry: a legacy record (no revision yet) or a tombstone. */
export type McpOAuthTokenSeedEntry =
  | McpOAuthTokenRecord
  | McpOAuthTokenTombstone;

/**
 * A seed's material, the records main's token file holds decrypted
 * (`{ version: 1, records }`, no revisions), with tombstones allowed.
 * Strict like {@link parseMcpOAuthTokenDocument}: one bad entry, a key that
 * disagrees with its record's ids, or a key or count past the result's
 * bounds rejects the whole seed. Fixed messages only.
 */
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
    // Every key is `serverId:configId`, so none is `__proto__`.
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

/**
 * The newest-wins seed merge (r3 §2, a third CF-0 seed mode). Per key, the
 * entry with the later `updatedAt` (a tombstone's `at`) wins; a tie, or an
 * unparseable time on the seed's side, keeps the vault's entry. Nothing is
 * filtered by repository existence: plugin tokens live under derived ids.
 * A seed record whose key disagrees with its ids rejects the whole seed.
 * Pure; the seed operation itself belongs to CF-0.
 */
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
