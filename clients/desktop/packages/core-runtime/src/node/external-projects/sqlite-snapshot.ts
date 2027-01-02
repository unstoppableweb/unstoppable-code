import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isErrnoException, isRecord } from '../type-guards';

export const MAX_STORE_DB_BYTES = 512 * 1024 * 1024;

export class StoreMissingError extends Error {
  constructor(dbPath: string) {
    super(`Store database not found: ${dbPath}`);
    this.name = 'StoreMissingError';
  }
}

export class StoreTooLargeError extends Error {
  constructor(readonly sizeBytes: number) {
    super(`Store database is too large to import (${sizeBytes} bytes).`);
    this.name = 'StoreTooLargeError';
  }
}

export class StoreSchemaError extends Error {
  constructor(readonly missing: string) {
    super(`Store schema is missing ${missing}.`);
    this.name = 'StoreSchemaError';
  }
}

export interface SqliteSnapshotOptions {
  maxBytes: number;
  tmpRoot?: string;
  retryWithinMs?: number;
}

async function sizeIfPresent(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return 0;
    throw error;
  }
}

async function copyIfPresent(from: string, to: string): Promise<void> {
  try {
    await copyFile(from, to);
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
  }
}

function isFinalSnapshotError(error: unknown): boolean {
  return (
    error instanceof StoreMissingError ||
    error instanceof StoreTooLargeError ||
    error instanceof StoreSchemaError
  );
}

export async function withSqliteSnapshot<T>(
  dbPath: string,
  options: SqliteSnapshotOptions,
  fn: (db: DatabaseSync) => T,
): Promise<T> {
  const startedAt = performance.now();
  try {
    return await readSnapshotOnce(dbPath, options, fn);
  } catch (error) {
    if (isFinalSnapshotError(error)) throw error;
    const { retryWithinMs } = options;
    if (
      retryWithinMs !== undefined &&
      performance.now() - startedAt > retryWithinMs
    )
      throw error;
    return readSnapshotOnce(dbPath, options, fn);
  }
}

async function readSnapshotOnce<T>(
  dbPath: string,
  options: SqliteSnapshotOptions,
  fn: (db: DatabaseSync) => T,
): Promise<T> {
  let sizeBytes: number;
  try {
    sizeBytes = (await stat(dbPath)).size;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT')
      throw new StoreMissingError(dbPath);
    throw error;
  }
  sizeBytes += await sizeIfPresent(`${dbPath}-wal`);
  if (sizeBytes > options.maxBytes) throw new StoreTooLargeError(sizeBytes);
  const directory = await mkdtemp(
    join(options.tmpRoot ?? tmpdir(), 'canopy-store-'),
  );
  try {
    const copy = join(directory, 'store.db');
    await copyFile(dbPath, copy);
    await copyIfPresent(`${dbPath}-wal`, `${copy}-wal`);
    const copiedBytes =
      (await stat(copy)).size + (await sizeIfPresent(`${copy}-wal`));
    if (copiedBytes > options.maxBytes)
      throw new StoreTooLargeError(copiedBytes);
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function requireTables(
  db: DatabaseSync,
  required: Record<string, string[]>,
): string | null {
  for (const [table, columns] of Object.entries(required)) {
    const present = new Set<string>();
    for (const row of db.prepare(`pragma table_info("${table}")`).all()) {
      if (isRecord(row) && typeof row.name === 'string') present.add(row.name);
    }
    for (const column of columns) {
      if (!present.has(column)) return `${table}.${column}`;
    }
  }
  return null;
}
