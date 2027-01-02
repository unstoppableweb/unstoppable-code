import { mkdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { observeStoragePathSync } from '../../storage-path-observation';
import { isSqliteRow } from './sqlite-rows';

export const CHAT_SEARCH_SCHEMA_VERSION = 12;

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

const REQUIRED_TABLES = [
  'search_meta',
  'chat_docs',
  'source_files',
  'chat_fts',
];

const CREATE_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE search_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE chat_docs (
    doc_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    worktree_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    source TEXT NOT NULL,
    document_kind TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    provider_type TEXT,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER,
    expires_at INTEGER,
    message_count INTEGER NOT NULL DEFAULT 0,
    review_status TEXT,
    transcript_fingerprint TEXT,
    committed_fingerprint TEXT,
    body_fts_rowid INTEGER,
    active_fts_rowid INTEGER,
    parent_doc_id TEXT,
    delegation_id TEXT,
    run_generation INTEGER
  )`,
  `CREATE INDEX idx_chat_docs_scope ON chat_docs(project_id, worktree_id)`,
  `CREATE INDEX idx_chat_docs_updated ON chat_docs(updated_at DESC)`,
  `CREATE INDEX idx_chat_docs_parent ON chat_docs(parent_doc_id, document_kind)`,
  `CREATE TABLE source_files (
    file_key TEXT PRIMARY KEY,
    mtime_ms INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL
  )`,
  `CREATE VIRTUAL TABLE chat_fts USING fts5(
    doc_id UNINDEXED,
    title,
    body,
    tokenize = 'porter unicode61'
  )`,
];

const ADDITIVE_CHAT_DOC_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['committed_fingerprint', 'TEXT'],
  ['active_fts_rowid', 'INTEGER'],
  ['parent_doc_id', 'TEXT'],
  ['delegation_id', 'TEXT'],
  ['run_generation', 'INTEGER'],
];

const SCOPE_MARK_TABLE = `CREATE TABLE IF NOT EXISTS chat_scope_marks (
    project_id TEXT NOT NULL,
    worktree_id TEXT NOT NULL,
    format INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (project_id, worktree_id)
  )`;
const SCOPE_MARK_TRIGGERS: ReadonlyArray<
  readonly [event: 'INSERT' | 'UPDATE' | 'DELETE', row: 'NEW' | 'OLD']
> = [
  ['INSERT', 'NEW'],
  ['UPDATE', 'NEW'],
  ['UPDATE', 'OLD'],
  ['DELETE', 'OLD'],
];

const scopeMarkTriggerName = (event: string, row: string): string =>
  `chat_docs_${event.toLowerCase()}_${row.toLowerCase()}_drops_scope_mark`;

function ensureScopeMarks(db: DatabaseSync): void {
  const present = db.prepare(
    `SELECT 1 FROM sqlite_master
     WHERE type = 'trigger' AND tbl_name = 'chat_docs' AND name = ?`,
  );
  if (
    tableExists(db, 'chat_scope_marks') &&
    SCOPE_MARK_TRIGGERS.every(
      ([event, row]) =>
        present.get(scopeMarkTriggerName(event, row)) !== undefined,
    )
  )
    return;
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec(SCOPE_MARK_TABLE);
    db.exec('DELETE FROM chat_scope_marks;');
    for (const [event, row] of SCOPE_MARK_TRIGGERS)
      db.exec(
        `CREATE TRIGGER IF NOT EXISTS ${scopeMarkTriggerName(event, row)}
         AFTER ${event} ON chat_docs
         WHEN ${row}.source IN ('live', 'worktree-archive')
         BEGIN
           DELETE FROM chat_scope_marks
           WHERE project_id = ${row}.project_id
             AND worktree_id = ${row}.worktree_id;
         END`,
      );
    db.exec('COMMIT;');
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    throw error;
  }
}

function addMissingColumns(db: DatabaseSync): void {
  const rows: unknown[] = db.prepare('PRAGMA table_info(chat_docs)').all();
  const existing = new Set(
    rows.flatMap((row) =>
      isSqliteRow(row) && typeof row.name === 'string' ? [row.name] : [],
    ),
  );
  for (const [name, type] of ADDITIVE_CHAT_DOC_COLUMNS)
    if (!existing.has(name))
      db.exec(`ALTER TABLE chat_docs ADD COLUMN ${name} ${type};`);
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1
         FROM sqlite_master
         WHERE type = 'table' AND name = ?`,
      )
      .get(tableName) !== undefined
  );
}

function readSchemaVersion(db: DatabaseSync): number | null {
  if (!tableExists(db, 'search_meta')) {
    return null;
  }
  const row: unknown = db
    .prepare(`SELECT value FROM search_meta WHERE key = 'schema_version'`)
    .get();
  if (!isSqliteRow(row) || typeof row.value !== 'string' || !row.value.trim()) {
    return null;
  }
  const version = Number(row.value);
  return Number.isInteger(version) ? version : null;
}

function rebuildSchema(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec('DROP TABLE IF EXISTS chat_fts;');
    db.exec('DROP TABLE IF EXISTS source_files;');
    db.exec('DROP TABLE IF EXISTS chat_docs;');
    db.exec('DROP TABLE IF EXISTS search_meta;');
    db.exec('DROP TABLE IF EXISTS chat_scope_marks;');
    for (const statement of CREATE_SCHEMA_STATEMENTS) {
      db.exec(statement);
    }
    db.prepare(
      `INSERT INTO search_meta (key, value) VALUES ('schema_version', ?)`,
    ).run(String(CHAT_SEARCH_SCHEMA_VERSION));
    db.exec('COMMIT;');
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {}
    throw error;
  }
}

function initializeDatabase(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  if (REQUIRED_TABLES.some((tableName) => !tableExists(db, tableName))) {
    rebuildSchema(db);
  }
  addMissingColumns(db);
  ensureScopeMarks(db);
}

function closeQuietly(db: DatabaseSync | null): void {
  try {
    db?.close();
  } catch {}
}

function databaseFilePaths(dbPath: string): string[] {
  return [dbPath, `${dbPath}-shm`, `${dbPath}-wal`, `${dbPath}-journal`];
}

function isNotDirectoryError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOTDIR'
  );
}

function isAbsent(path: string): boolean {
  try {
    return observeStoragePathSync(path).kind === 'missing';
  } catch {
    return false;
  }
}

function reportsCorruption(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('errcode' in error))
    return false;
  const code = error.errcode;
  if (typeof code !== 'number' || !Number.isSafeInteger(code) || code < 0)
    return false;
  const primary = code & 0xff;
  return primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB;
}

function removeDatabaseFiles(dbPath: string): boolean {
  const paths = databaseFilePaths(dbPath);
  let removed = true;
  for (const path of paths) {
    try {
      rmSync(path, { force: true });
    } catch (error) {
      if (!isNotDirectoryError(error)) removed = false;
    }
  }
  return removed;
}

function openInMemoryDatabase(): DatabaseSync {
  const fallback = new DatabaseSync(':memory:');
  initializeDatabase(fallback);
  return fallback;
}

export class ChatSearchIndexPurgeError extends Error {
  override readonly name = 'ChatSearchIndexPurgeError';
}

export function openChatSearchDatabase(
  dbPath: string,
  options: { failIfUnpurgeable?: boolean } = {},
): DatabaseSync {
  if (dbPath === ':memory:') return openInMemoryDatabase();

  let canRelocate = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    let db: DatabaseSync | null = null;
    let replace: boolean;
    try {
      mkdirSync(dirname(dbPath), { recursive: true });
      db = new DatabaseSync(dbPath, { timeout: 5_000 });
      const version = readSchemaVersion(db);
      canRelocate =
        version === CHAT_SEARCH_SCHEMA_VERSION ||
        (version === null &&
          db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get() ===
            undefined);
      if (canRelocate) {
        initializeDatabase(db);
        return db;
      }
      replace = true;
    } catch (error) {
      replace = reportsCorruption(error);
    }
    closeQuietly(db);
    if (replace && removeDatabaseFiles(dbPath)) {
      canRelocate = true;
      continue;
    }
    if (!options.failIfUnpurgeable) break;
    if (!replace && (canRelocate || databaseFilePaths(dbPath).every(isAbsent)))
      break;
    throw new ChatSearchIndexPurgeError(
      'The previous search index could not be verified or removed.',
    );
  }
  return openInMemoryDatabase();
}

export async function removeLegacyChatSearchIndexFiles(
  legacyDbPath: string,
): Promise<void> {
  await Promise.all(
    databaseFilePaths(legacyDbPath).map((path) => rm(path, { force: true })),
  );
}
