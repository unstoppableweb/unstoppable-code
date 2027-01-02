import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { W5CommitLogError } from './errors';
import { workspaceCreationDiagnosticsSchema } from './reservation-diagnostics';

import { W5_COMMIT_LOG_SCHEMA_VERSION } from './schema-version';
export { W5_COMMIT_LOG_SCHEMA_VERSION } from './schema-version';

const SCHEMA_V2 = [
  `CREATE TABLE w5_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE w5_revisions (
    resource TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision >= 1)
  ) STRICT`,
  `CREATE TABLE w5_commits (
    commit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    operation TEXT NOT NULL,
    outcome_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('committed', 'applied', 'recovery-required')),
    diagnostics_json TEXT,
    committed_at TEXT NOT NULL,
    completed_at TEXT,
    outcome_expired INTEGER NOT NULL DEFAULT 0 CHECK (outcome_expired IN (0, 1))
  ) STRICT`,
  `CREATE INDEX w5_commits_by_state ON w5_commits (state, commit_id)`,
  `CREATE INDEX w5_commits_to_compact ON w5_commits (completed_at, commit_id)
    WHERE state = 'applied' AND outcome_expired = 0`,
  `CREATE TABLE w5_commit_files (
    commit_id INTEGER NOT NULL REFERENCES w5_commits (commit_id),
    path TEXT NOT NULL,
    previous_fingerprint TEXT,
    new_fingerprint TEXT,
    contents TEXT,
    PRIMARY KEY (commit_id, path)
  ) STRICT`,
  `CREATE INDEX w5_commit_files_by_path ON w5_commit_files (path, commit_id)`,
  `CREATE TABLE w5_receipts (
    caller TEXT NOT NULL,
    operation TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    commit_id INTEGER NOT NULL REFERENCES w5_commits (commit_id),
    PRIMARY KEY (caller, operation, idempotency_key)
  ) STRICT`,
  `CREATE TABLE w5_reservations (
    reservation_id TEXT PRIMARY KEY,
    operation TEXT NOT NULL,
    caller TEXT,
    idempotency_key TEXT,
    fingerprint TEXT,
    state TEXT NOT NULL CHECK (state IN ('reserved', 'recovery-required')),
    diagnostics_json TEXT NOT NULL,
    reserved_at TEXT NOT NULL
  ) STRICT`,
  `CREATE UNIQUE INDEX w5_reservations_by_key
    ON w5_reservations (caller, operation, idempotency_key)
    WHERE idempotency_key IS NOT NULL`,
];

const malformed = (column: string): string =>
  `(${column} IS NOT NULL AND (length(CAST(${column} AS BLOB)) != 64 OR ltrim(${column}, '0123456789abcdef') != ''))`;

interface FileRowKey {
  path: string;
  commitId: string;
}

function neighbour(
  alias: string,
  row: FileRowKey,
  side: 'before' | 'after',
  skip?: FileRowKey,
): string {
  const ignored = skip
    ? ` AND NOT (${alias}.path = ${skip.path} AND ${alias}.commit_id = ${skip.commitId})`
    : '';
  return `FROM w5_commit_files ${alias} INDEXED BY w5_commit_files_by_path
    WHERE ${alias}.path = ${row.path}
    AND ${alias}.commit_id ${side === 'before' ? '<' : '>'} ${row.commitId}${ignored}
    ORDER BY ${alias}.commit_id ${side === 'before' ? 'DESC' : 'ASC'} LIMIT 1`;
}

interface Predecessor {
  exists: string;
  image: string;
}

function predecessorOf(row: FileRowKey, skip?: FileRowKey): Predecessor {
  const from = neighbour('p', row, 'before', skip);
  return {
    exists: `EXISTS (SELECT 1 ${from})`,
    image: `(SELECT p.new_fingerprint ${from})`,
  };
}

function chainBreak(
  row: { previous: string; image: string },
  predecessor: Predecessor,
): string {
  return `(CASE WHEN ${malformed(row.previous)} OR ${malformed(row.image)} THEN 1
    WHEN NOT ${predecessor.exists} THEN 0
    ELSE ${row.previous} IS NOT ${predecessor.image} END)`;
}

const SUCCESSOR = {
  previous: 's.previous_fingerprint',
  image: 's.new_fingerprint',
};

function successor(
  expression: string,
  row: FileRowKey,
  skip?: FileRowKey,
): string {
  return `COALESCE((SELECT ${expression} ${neighbour('s', row, 'after', skip)}), 0)`;
}

const NEW_ROW = { path: 'NEW.path', commitId: 'NEW.commit_id' };
const OLD_ROW = { path: 'OLD.path', commitId: 'OLD.commit_id' };

function chainInsert(): string {
  const before = predecessorOf(NEW_ROW);
  const row = {
    previous: 'NEW.previous_fingerprint',
    image: 'NEW.new_fingerprint',
  };
  const relinked = `${chainBreak(SUCCESSOR, { exists: '1', image: row.image })} - ${chainBreak(SUCCESSOR, before)}`;
  const change = `${chainBreak(row, before)} + ${successor(relinked, NEW_ROW)}`;
  return `UPDATE w5_file_chains SET decisions = decisions + 1,
      starts_absent = CASE WHEN ${before.exists} THEN starts_absent ELSE ${row.previous} IS NULL END,
      discontinuities = discontinuities + ${change}
    WHERE path = NEW.path;
    INSERT INTO w5_file_chains (path, decisions, starts_absent, discontinuities)
      SELECT NEW.path, 1, ${row.previous} IS NULL, ${change}
      WHERE NOT EXISTS (SELECT 1 FROM w5_file_chains WHERE path = NEW.path);`;
}

function chainDelete(skip?: FileRowKey): string {
  const before = predecessorOf(OLD_ROW, skip);
  const row = {
    previous: 'OLD.previous_fingerprint',
    image: 'OLD.new_fingerprint',
  };
  const relinked = `${chainBreak(SUCCESSOR, before)} - ${chainBreak(SUCCESSOR, { exists: '1', image: row.image })}`;
  return `DELETE FROM w5_file_chains WHERE path = OLD.path AND decisions = 1;
    UPDATE w5_file_chains SET decisions = decisions - 1,
      starts_absent = CASE WHEN ${before.exists} THEN starts_absent
        ELSE ${successor('s.previous_fingerprint IS NULL', OLD_ROW, skip)} END,
      discontinuities = discontinuities - ${chainBreak(row, before)} + ${successor(relinked, OLD_ROW, skip)}
    WHERE path = OLD.path;`;
}

const SCHEMA_V3_TABLES = [
  `CREATE TABLE w5_file_chains (
    path TEXT PRIMARY KEY,
    decisions INTEGER NOT NULL CHECK (decisions > 0),
    starts_absent INTEGER NOT NULL CHECK (starts_absent IN (0, 1)),
    discontinuities INTEGER NOT NULL CHECK (discontinuities BETWEEN 0 AND decisions)
  ) STRICT`,
  `CREATE TABLE w5_commit_totals (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    retained INTEGER NOT NULL CHECK (retained >= 0)
  ) STRICT`,
];

const SCHEMA_V3_BACKFILL = [
  `INSERT INTO w5_file_chains (path, decisions, starts_absent, discontinuities)
    SELECT path, COUNT(*), MAX(position = 1 AND previous IS NULL), SUM(CASE
      WHEN ${malformed('previous')} OR ${malformed('image')} THEN 1
      WHEN position = 1 THEN 0
      ELSE previous IS NOT before END)
    FROM (SELECT path, previous_fingerprint AS previous, new_fingerprint AS image,
      LAG(new_fingerprint) OVER chain AS before,
      ROW_NUMBER() OVER chain AS position
      FROM w5_commit_files WINDOW chain AS (PARTITION BY path ORDER BY commit_id))
    GROUP BY path`,
  `INSERT INTO w5_commit_totals (singleton, retained)
    SELECT 1, COUNT(*) FROM w5_commits`,
];

const SCHEMA_V3_TRIGGERS = [
  `CREATE TRIGGER w5_file_chains_insert AFTER INSERT ON w5_commit_files
    BEGIN ${chainInsert()} END`,
  `CREATE TRIGGER w5_file_chains_delete AFTER DELETE ON w5_commit_files
    BEGIN ${chainDelete()} END`,
  `CREATE TRIGGER w5_file_chains_update
    AFTER UPDATE OF commit_id, path, previous_fingerprint, new_fingerprint ON w5_commit_files
    BEGIN ${chainDelete(NEW_ROW)} ${chainInsert()} END`,
  `CREATE TRIGGER w5_commit_totals_insert AFTER INSERT ON w5_commits
    BEGIN UPDATE w5_commit_totals SET retained = retained + 1; END`,
  `CREATE TRIGGER w5_commit_totals_delete AFTER DELETE ON w5_commits
    BEGIN UPDATE w5_commit_totals SET retained = retained - 1; END`,
];

function closeQuietly(db: DatabaseSync): void {
  try {
    if (db.isOpen) db.close();
  } catch {}
}

function isLockedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'errcode');
  return typeof code === 'number' && (code & 0xff) >= 5 && (code & 0xff) <= 6;
}

function pragmaText(db: DatabaseSync, pragma: string, column: string): string {
  const value = db.prepare(`PRAGMA ${pragma}`).get()?.[column];
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function ensureLogId(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO w5_meta (key, value) SELECT 'log_id', ?
     WHERE NOT EXISTS (SELECT 1 FROM w5_meta WHERE key = 'log_id')`,
  ).run(randomUUID());
}

export function readSchemaVersion(db: DatabaseSync): number | null {
  const table = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'w5_meta'`,
    )
    .get();
  if (!table) return null;
  const value = db
    .prepare(`SELECT value FROM w5_meta WHERE key = 'schema_version'`)
    .get()?.value;
  return typeof value === 'string' ? Number(value) : null;
}

function migrateV1(db: DatabaseSync, migratedAt: string): void {
  db.exec('ALTER TABLE w5_commits ADD COLUMN completed_at TEXT');
  db.exec(`ALTER TABLE w5_commits ADD COLUMN outcome_expired INTEGER
    NOT NULL DEFAULT 0 CHECK (outcome_expired IN (0, 1))`);
  db.exec('ALTER TABLE w5_commit_files ADD COLUMN new_fingerprint TEXT');
  db.prepare(
    `UPDATE w5_commits SET completed_at = ? WHERE state = 'applied'`,
  ).run(migratedAt);
  const update = db.prepare(`UPDATE w5_commit_files SET new_fingerprint = ?,
    contents = CASE WHEN ? = 'applied' THEN NULL ELSE contents END
    WHERE commit_id = ? AND path = ?`);
  const rows = db
    .prepare(
      `SELECT f.commit_id, f.path, f.contents, c.state
    FROM w5_commit_files f JOIN w5_commits c USING (commit_id)`,
    )
    .iterate();
  for (let next = rows.next(); !next.done; next = rows.next()) {
    const row = next.value;
    const fingerprint =
      typeof row.contents === 'string'
        ? createHash('sha256').update(row.contents, 'utf8').digest('hex')
        : null;
    update.run(fingerprint, row.state, row.commit_id, row.path);
  }
  db.exec(`CREATE INDEX w5_commits_to_compact ON w5_commits (completed_at, commit_id)
    WHERE state = 'applied' AND outcome_expired = 0`);
}

function migrateV2(db: DatabaseSync): void {
  for (const statement of [
    ...SCHEMA_V3_TABLES,
    ...SCHEMA_V3_BACKFILL,
    ...SCHEMA_V3_TRIGGERS,
  ])
    db.exec(statement);
}

function migrate(db: DatabaseSync, migratedAt: string): void {
  const version = readSchemaVersion(db);
  if (version === W5_COMMIT_LOG_SCHEMA_VERSION) return;
  if (version !== null && version !== 1 && version !== 2 && version !== 3) {
    throw new W5CommitLogError(
      'UNSUPPORTED_SCHEMA',
      `The W5 commit log has schema ${String(version)}; this build reads ${String(W5_COMMIT_LOG_SCHEMA_VERSION)}.`,
    );
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (version === 1) migrateV1(db, migratedAt);
    else if (version === null)
      for (const statement of SCHEMA_V2) db.exec(statement);
    if (version !== 3) migrateV2(db);
    db.exec('ALTER TABLE w5_reservations ADD COLUMN workspace_identity TEXT');
    db.exec(
      'CREATE UNIQUE INDEX w5_workspace_identity ON w5_reservations(lower(workspace_identity)) WHERE workspace_identity IS NOT NULL',
    );
    db.exec(`CREATE TABLE w5_legacy_workspace_claims (
      reservation_id TEXT PRIMARY KEY REFERENCES w5_reservations(reservation_id) ON DELETE CASCADE,
      workspace_identity TEXT
    ) STRICT`);
    const legacy = db.prepare(`INSERT INTO w5_legacy_workspace_claims
      (reservation_id, workspace_identity) VALUES (?, ?)`);
    for (const row of db
      .prepare(
        `SELECT reservation_id, operation, diagnostics_json
      FROM w5_reservations`,
      )
      .all()) {
      if (
        ![
          'core.workspace.create',
          'core.workspace.import',
          'core.workspace.composition.combine',
          'core.workspace.composition.promote',
          'core.workspace.composition.split',
          'core.sharedContainer.fork',
        ].includes(String(row.operation))
      )
        continue;
      let diagnostics: unknown;
      try {
        diagnostics =
          typeof row.diagnostics_json === 'string'
            ? JSON.parse(row.diagnostics_json)
            : null;
      } catch {
        diagnostics = null;
      }
      const parsed = workspaceCreationDiagnosticsSchema.safeParse(diagnostics);
      legacy.run(
        row.reservation_id,
        parsed.success ? parsed.data.workspaceId : null,
      );
    }
    db.prepare(
      `INSERT INTO w5_meta (key, value) VALUES ('schema_version', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(String(W5_COMMIT_LOG_SCHEMA_VERSION));
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function openW5CommitLogDatabase(
  databasePath: string,
  openBusyTimeoutMs = 2_000,
  migratedAt = new Date().toISOString(),
  onUpgrade?: () => void,
): DatabaseSync {
  let db: DatabaseSync;
  try {
    mkdirSync(dirname(databasePath), { recursive: true });
    db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true });
  } catch (error) {
    throw new W5CommitLogError(
      'STORAGE_UNAVAILABLE',
      'Could not open the W5 commit log.',
      error,
    );
  }
  try {
    db.exec(`PRAGMA busy_timeout = ${String(openBusyTimeoutMs)}`);
    if (
      pragmaText(db, 'locking_mode = EXCLUSIVE', 'locking_mode') !== 'exclusive'
    ) {
      throw new W5CommitLogError(
        'STORAGE_UNAVAILABLE',
        'Exclusive locking is unavailable.',
      );
    }
    if (pragmaText(db, 'journal_mode = WAL', 'journal_mode') !== 'wal') {
      throw new W5CommitLogError(
        'STORAGE_UNAVAILABLE',
        'WAL journaling is unavailable.',
      );
    }
    db.exec('PRAGMA synchronous = FULL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('BEGIN IMMEDIATE');
    db.exec('COMMIT');
    db.exec('PRAGMA busy_timeout = 0');
    onUpgrade?.();
    migrate(db, migratedAt);
    ensureLogId(db);
    return db;
  } catch (error) {
    closeQuietly(db);
    if (error instanceof W5CommitLogError) throw error;
    if (isLockedError(error)) {
      throw new W5CommitLogError(
        'WRITER_UNAVAILABLE',
        'Another writer holds the W5 commit log.',
        error,
      );
    }
    throw new W5CommitLogError(
      'STORAGE_UNAVAILABLE',
      'Could not open the W5 commit log.',
      error,
    );
  }
}
