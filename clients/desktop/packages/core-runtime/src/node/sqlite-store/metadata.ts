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

export const OWNERSHIP_MARK_SQL = `CREATE TABLE ${META_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`;

type MetadataReader = Pick<SqliteStoreStatements, 'get'>;

export type ExistingStoreMetadata =
  | { readonly kind: 'supported'; readonly schemaVersion: number }
  | { readonly kind: 'newer_schema'; readonly schemaVersion: number }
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

function holdsOnlyOwnershipMark(sql: MetadataReader): boolean {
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
  return (
    schema?.['total'] === 2 &&
    schema['mark_objects'] === 2 &&
    sql.get(`SELECT count(*) AS total FROM main.${META_TABLE}`)?.['total'] === 2
  );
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

export function classifyExistingStoreMetadata(
  sql: MetadataReader,
  definition: Pick<SqliteStoreDefinition, 'id' | 'schemaVersion'>,
): ExistingStoreMetadata {
  const ownership = classifyStoreOwnership(sql, definition);
  if (ownership.kind === 'newer_foundation') return ownership;

  const storedSchema = readMeta(sql, SCHEMA_VERSION);
  if (storedSchema === undefined && holdsOnlyOwnershipMark(sql)) {
    return { kind: 'supported', schemaVersion: 0 };
  }
  const schemaVersion = requireStoredVersion(storedSchema, SCHEMA_VERSION);
  return schemaVersion > definition.schemaVersion
    ? { kind: 'newer_schema', schemaVersion }
    : { kind: 'supported', schemaVersion };
}
