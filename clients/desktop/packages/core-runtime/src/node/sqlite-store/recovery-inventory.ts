import { type BigIntStats, lstatSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { SqliteStoreDefinition } from './definition';
import {
  isSqliteStoreError,
  ownSqlitePrimaryCode,
  SqliteStoreError,
} from './errors';
import {
  classifyStoreOwnership,
  hasMetaTable,
  readMeta,
  STORE_ID,
} from './metadata';
import { foldedPathIdentity } from './path-identity';
import { copySourceChanged } from './private-image-copy';
import { createStatementCache } from './statement-cache';

/*
 * Crash-state inventory of a store file (CAN-7173 recovery). It reads only
 * pathname facts of the side files. The host process holds no descriptor on
 * the original main file: closing one drops this process's SQLite locks.
 */

const SIDE_SUFFIXES = ['-wal', '-journal', '-shm'] as const;
type SideSuffix = (typeof SIDE_SUFFIXES)[number];

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** The present side files with their checked `lstat` snapshot. */
export type SideSnapshot = ReadonlyMap<SideSuffix, BigIntStats>;

/**
 * `clean`: no side file. `zero_byte`: every present side file is empty, so
 * SQLite has nothing to replay. `copy`: a non-empty `-wal`.
 */
export type RecoveryRoute = 'clean' | 'zero_byte' | 'copy';

export interface StoreInventory {
  readonly route: RecoveryRoute;
  readonly sides: SideSnapshot;
}

function refused(
  reason: 'STORE_UNAVAILABLE' | 'STORE_MISMATCH',
  step: string,
): SqliteStoreError {
  return new SqliteStoreError(reason, undefined, { step });
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

async function lstatIfPresent(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** Same kernel facts: the snapshot of the design (identity, size, times, owner, mode, links). */
export function sameFileFacts(
  before: BigIntStats,
  after: BigIntStats,
): boolean {
  return (
    before.isFile() &&
    after.isFile() &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.uid === after.uid &&
    before.gid === after.gid &&
    before.nlink === after.nlink &&
    before.mode === after.mode &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

function collidesWithDatabaseName(
  name: string,
  folderDatabaseNames: ReadonlySet<string>,
): boolean {
  const folded = foldedPathIdentity(name);
  for (const database of folderDatabaseNames) {
    if (database === name || foldedPathIdentity(database) === folded) {
      return true;
    }
  }
  return false;
}

/**
 * Takes the inventory before any effect. A `-shm`, a side file without its
 * main, and a non-empty `-journal` refuse here. The first `lstat` is the
 * snapshot: every later read, the trust check included, only compares with
 * it. A side file shares no inode with the main: both have one link.
 */
export async function takeStoreInventory(
  file: string,
  main: BigIntStats | undefined,
  folderDatabaseNames: ReadonlySet<string>,
  trustSide: (path: string) => Promise<BigIntStats>,
): Promise<StoreInventory> {
  const found = new Map<SideSuffix, BigIntStats>();
  for (const suffix of SIDE_SUFFIXES) {
    const entry = await lstatIfPresent(`${file}${suffix}`);
    if (entry !== undefined) found.set(suffix, entry);
  }
  if (found.size === 0) return { route: 'clean', sides: found };
  if (found.has('-shm')) {
    throw refused('STORE_UNAVAILABLE', 'recovery_shm_present');
  }
  if (main === undefined) {
    throw refused('STORE_UNAVAILABLE', 'recovery_main_missing');
  }
  const snapshot: OriginalSnapshot = { file, main, sides: found };
  const journal = found.get('-journal');
  if (journal !== undefined && journal.size !== 0n) {
    throw refused('STORE_UNAVAILABLE', 'recovery_journal_present');
  }
  for (const [suffix, seen] of found) {
    const path = `${file}${suffix}`;
    if (collidesWithDatabaseName(basename(path), folderDatabaseNames)) {
      throw new SqliteStoreError('INVALID_REQUEST', undefined, {
        step: 'path',
      });
    }
    await mapOnChange(snapshot, 'side_trust', async (): Promise<void> => {
      const trusted = await trustSide(path);
      if (!sameFileFacts(seen, trusted)) throw sideChanged(suffix, trusted);
    });
  }
  await requireSideSnapshot(file, found);
  const empty = [...found.values()].every((entry) => entry.size === 0n);
  return { route: empty ? 'zero_byte' : 'copy', sides: found };
}

/** The first inventory `lstat` of the main and of each side file. */
export interface OriginalSnapshot {
  readonly file: string;
  readonly main: BigIntStats;
  readonly sides: SideSnapshot;
}

/** A boundary that reads or verifies the original. */
export type OriginalStep =
  | 'side_trust'
  | 'main_trust'
  | 'probe'
  | 'gate'
  | 'live_open'
  | 'live_check';

/** The typed refusal for the first difference from the snapshot, if any. */
async function snapshotChange(
  snapshot: OriginalSnapshot,
): Promise<SqliteStoreError | undefined> {
  const main = await lstatIfPresent(snapshot.file);
  if (main === undefined || !sameFileFacts(snapshot.main, main)) {
    return copySourceChanged();
  }
  for (const suffix of SIDE_SUFFIXES) {
    const entry = await lstatIfPresent(`${snapshot.file}${suffix}`);
    if (!sideMatches(snapshot.sides.get(suffix), entry)) {
      return sideChanged(suffix, entry);
    }
  }
  return undefined;
}

function isOwnershipOrVersionRejection(error: unknown): boolean {
  if (!isSqliteStoreError(error)) return false;
  const step = error.details?.['step'];
  return (
    error.reason === 'STORE_MISMATCH' ||
    step === 'schema_version' ||
    step === 'foundation_version' ||
    step === 'recovery_live_mismatch'
  );
}

/**
 * The one mapping of a failed read or verification of the original. On a
 * throw it compares the original with the first snapshot: a change keeps its
 * typed refusal (`copy_source_changed`, or the journal and `-shm` steps).
 * An unchanged original keeps the error, except that a typed ownership or
 * version rejection at the live check of the copy route is
 * `recovery_live_mismatch`. Lock contention and operational errors stay.
 */
export async function mapOnChange<T>(
  snapshot: OriginalSnapshot,
  step: OriginalStep,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const changed = await snapshotChange(snapshot).catch(
      (): undefined => undefined,
    );
    if (changed !== undefined) throw changed;
    if (step === 'live_check' && isOwnershipOrVersionRejection(error)) {
      throw new SqliteStoreError('STORE_DAMAGED', undefined, {
        step: 'recovery_live_mismatch',
      });
    }
    throw error;
  }
}

/** The refusal for a side file that differs from its snapshot. */
function sideChanged(
  suffix: SideSuffix,
  entry: BigIntStats | undefined,
): SqliteStoreError {
  if (entry !== undefined && suffix === '-shm') {
    return refused('STORE_UNAVAILABLE', 'recovery_shm_present');
  }
  if (entry !== undefined && suffix === '-journal' && entry.size !== 0n) {
    return refused('STORE_UNAVAILABLE', 'recovery_journal_present');
  }
  return copySourceChanged();
}

/**
 * A side file must keep its snapshot: an inventoried side file that vanishes
 * is a change (the next open sees the new state), and a new one is a change.
 */
function sideMatches(
  seen: BigIntStats | undefined,
  entry: BigIntStats | undefined,
): boolean {
  if (entry === undefined) return seen === undefined;
  return seen !== undefined && sameFileFacts(seen, entry);
}

export async function requireSideSnapshot(
  file: string,
  sides: SideSnapshot,
): Promise<void> {
  for (const suffix of SIDE_SUFFIXES) {
    const entry = await lstatIfPresent(`${file}${suffix}`);
    if (!sideMatches(sides.get(suffix), entry)) {
      throw sideChanged(suffix, entry);
    }
  }
}

/** The same check, synchronous, for the turn before `BEGIN EXCLUSIVE`. */
export function requireSnapshotSync(
  file: string,
  main: BigIntStats,
  sides: SideSnapshot,
  refuseMain: () => SqliteStoreError,
): void {
  const now = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (now === undefined || !sameFileFacts(main, now)) throw refuseMain();
  for (const suffix of SIDE_SUFFIXES) {
    const entry = lstatSync(`${file}${suffix}`, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!sideMatches(sides.get(suffix), entry)) {
      throw sideChanged(suffix, entry);
    }
  }
}

/**
 * The probe: independent evidence from the ORIGINAL main before any copy.
 * An `immutable=1` read-only connection takes no lock, reads no side file
 * and cannot checkpoint, so it closes with `db.close()`. It reads only the
 * mark and the foundation version.
 */
export function probeStoreOwnership(
  file: string,
  definition: Pick<SqliteStoreDefinition, 'id'>,
): void {
  const url = pathToFileURL(file);
  url.searchParams.set('mode', 'ro');
  url.searchParams.set('immutable', '1');
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(url, { readOnly: true });
    const sql = createStatementCache(db);
    if (!hasMetaTable(sql) || readMeta(sql, STORE_ID) === undefined) {
      throw refused('STORE_MISMATCH', 'recovery_unmarked');
    }
    if (classifyStoreOwnership(sql, definition).kind === 'newer_foundation') {
      throw refused('STORE_UNAVAILABLE', 'foundation_version');
    }
  } catch (error) {
    const code = ownSqlitePrimaryCode(error);
    if (code === SQLITE_CORRUPT || code === SQLITE_NOTADB) {
      throw refused('STORE_UNAVAILABLE', 'recovery_main_unreadable');
    }
    throw error;
  } finally {
    db?.close();
  }
}
