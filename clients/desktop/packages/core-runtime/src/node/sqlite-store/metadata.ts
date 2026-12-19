import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  SQLITE_STORE_FOUNDATION_VERSION,
  type SqliteStoreDefinition,
  type SqliteStoreStatements,
} from './definition';
import { SqliteStoreError } from './errors';

export const META_TABLE = 'canopy_store_meta';
export const STORE_ID = 'store_id';
export const SCHEMA_VERSION = 'schema_version';
export const FOUNDATION_VERSION = 'foundation_version';
const CREATION_ID = 'creation_id';
const COMMIT_TOKEN = 'commit_token';
const WRITE_MODE = 'write_mode';
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const OWNERSHIP_MARK_SQL = `CREATE TABLE ${META_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`;

type MetadataReader = Pick<SqliteStoreStatements, 'get'>;

export interface StoreDurability {
  readonly creationId: string | undefined;
  readonly token: string | undefined;
  readonly batched: boolean;
}

export type ExistingStoreMetadata =
  | {
      readonly kind: 'supported';
      readonly schemaVersion: number;
      readonly durability: StoreDurability;
    }
  | {
      readonly kind: 'newer_schema';
      readonly schemaVersion: number;
      readonly durability: StoreDurability;
    }
  | { readonly kind: 'newer_foundation'; readonly foundationVersion: number };

export function hasMetaTable(sql: MetadataReader): boolean {
  return (
    sql.get(
      "SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name = ?",
      META_TABLE,
    ) !== undefined
  );
}

export function readMeta(sql: MetadataReader, key: string): unknown {
  return sql.get(`SELECT value FROM main.${META_TABLE} WHERE key = ?`, key)?.[
    'value'
  ];
}

export function fileIncarnation(
  creationId: string,
  fileIdentity: string,
): string {
  return createHash('sha256')
    .update(`${creationId}/${fileIdentity}`)
    .digest('hex')
    .slice(0, 32);
}

function readIdentifier(
  sql: MetadataReader,
  key: typeof CREATION_ID | typeof COMMIT_TOKEN,
): string | undefined {
  const value = readMeta(sql, key);
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new SqliteStoreError('STORE_DAMAGED', undefined, { step: key });
  }
  return value;
}

export function readDurability(sql: MetadataReader): StoreDurability {
  const mode = readMeta(sql, WRITE_MODE);
  const creationId = readIdentifier(sql, CREATION_ID);
  const token = readIdentifier(sql, COMMIT_TOKEN);
  if (mode !== undefined && mode !== 'batched' && mode !== 'full') {
    throw new SqliteStoreError('STORE_DAMAGED', undefined, {
      step: WRITE_MODE,
    });
  }
  if (mode !== 'batched' && token !== undefined) {
    throw new SqliteStoreError('STORE_DAMAGED', undefined, {
      step: WRITE_MODE,
    });
  }
  return { creationId, token, batched: mode === 'batched' };
}

function requireTransaction(db: DatabaseSync): void {
  if (!db.isOpen || !db.isTransaction) {
    throw new SqliteStoreError('INTERNAL', undefined, {
      step: 'transaction_context',
    });
  }
}

export function writeCommitToken(db: DatabaseSync, token: string): void {
  requireTransaction(db);
  if (!UUID.test(token)) {
    throw new SqliteStoreError('INVALID_REQUEST', undefined, {
      step: COMMIT_TOKEN,
    });
  }
  const result = db
    .prepare(
      `UPDATE main.${META_TABLE} SET value = ? WHERE key = ? AND EXISTS
     (SELECT 1 FROM main.${META_TABLE} WHERE key = ? AND value = 'batched')`,
    )
    .run(token, COMMIT_TOKEN, WRITE_MODE);
  if (result.changes !== 1) {
    throw new SqliteStoreError('STORE_DAMAGED', undefined, {
      step: COMMIT_TOKEN,
    });
  }
}

export function initializeDurability(
  db: DatabaseSync,
  batched: boolean,
): StoreDurability {
  requireTransaction(db);
  const creationId = randomUUID();
  const token = batched ? randomUUID() : undefined;
  const insert = db.prepare(
    `INSERT INTO main.${META_TABLE} (key, value) VALUES (?, ?)`,
  );
  insert.run(CREATION_ID, creationId);
  if (token !== undefined) {
    insert.run(WRITE_MODE, 'batched');
    insert.run(COMMIT_TOKEN, token);
  }
  return { creationId, token, batched };
}

function requireStoredVersion(
  value: unknown,
  key: typeof SCHEMA_VERSION | typeof FOUNDATION_VERSION,
): number {
  if (typeof value === 'string') {
    const version = Number(value);
    if (
      Number.isSafeInteger(version) &&
      version > 0 &&
      String(version) === value
    ) {
      return version;
    }
  }
  throw new SqliteStoreError('STORE_DAMAGED', undefined, { step: key });
}

function holdsOnlyOwnershipMark(
  sql: MetadataReader,
  durability: StoreDurability,
): boolean {
  const schema = sql.get(
    `SELECT count(*) AS total,
            count(CASE
              WHEN tbl_name = '${META_TABLE}' AND (
                (type = 'table' AND name = '${META_TABLE}' AND sql = ?) OR
                (type = 'index' AND name = 'sqlite_autoindex_${META_TABLE}_1' AND sql IS NULL)
              ) THEN 1 END) AS mark_objects
     FROM main.sqlite_schema`,
    OWNERSHIP_MARK_SQL,
  );
  const rows = sql.get(`SELECT count(*) AS total FROM main.${META_TABLE}`)?.[
    'total'
  ];
  if (durability.batched) {
    if (
      durability.creationId === undefined ||
      durability.token === undefined ||
      rows !== 5
    )
      return false;
  } else if (rows !== (durability.creationId === undefined ? 2 : 3)) {
    return false;
  }
  return schema?.['total'] === 2 && schema['mark_objects'] === 2;
}

type StoreOwnership =
  | { readonly kind: 'owned' }
  | { readonly kind: 'newer_foundation'; readonly foundationVersion: number };

/** Checks the ownership mark and foundation version, but not the schema. */
export function classifyStoreOwnership(
  sql: MetadataReader,
  definition: Pick<SqliteStoreDefinition, 'id'>,
): StoreOwnership {
  if (!hasMetaTable(sql) || readMeta(sql, STORE_ID) !== definition.id) {
    throw new SqliteStoreError('STORE_MISMATCH');
  }

  const foundationVersion = requireStoredVersion(
    readMeta(sql, FOUNDATION_VERSION),
    FOUNDATION_VERSION,
  );
  if (foundationVersion > SQLITE_STORE_FOUNDATION_VERSION) {
    return { kind: 'newer_foundation', foundationVersion };
  }
  if (foundationVersion !== SQLITE_STORE_FOUNDATION_VERSION) {
    throw new SqliteStoreError('STORE_DAMAGED', undefined, {
      step: FOUNDATION_VERSION,
    });
  }
  return { kind: 'owned' };
}

export function requireBatchedProof(durability: StoreDurability): void {
  if (!durability.batched) return;
  if (durability.creationId === undefined) {
    throw new SqliteStoreError('STORE_DAMAGED', undefined, {
      step: CREATION_ID,
    });
  }
  if (durability.token === undefined) {
    throw new SqliteStoreError('STORE_DAMAGED', undefined, {
      step: COMMIT_TOKEN,
    });
  }
}

export function classifyExistingStoreMetadata(
  sql: MetadataReader,
  definition: Pick<SqliteStoreDefinition, 'id' | 'schemaVersion'>,
  batched: boolean,
): ExistingStoreMetadata {
  const ownership = classifyStoreOwnership(sql, definition);
  if (ownership.kind === 'newer_foundation') return ownership;

  const storedSchema = readMeta(sql, SCHEMA_VERSION);
  const durability = readDurability(sql);
  const schemaVersion =
    storedSchema === undefined && holdsOnlyOwnershipMark(sql, durability)
      ? 0
      : requireStoredVersion(storedSchema, SCHEMA_VERSION);
  if (durability.batched !== batched) {
    throw new SqliteStoreError('STORE_WRITE_REFUSED', undefined, {
      step: WRITE_MODE,
    });
  }
  if (schemaVersion > definition.schemaVersion) {
    requireBatchedProof(durability);
    return { kind: 'newer_schema', schemaVersion, durability };
  }
  return { kind: 'supported', schemaVersion, durability };
}
