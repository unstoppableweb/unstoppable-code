import { randomUUID } from 'node:crypto';
import { chmod, lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hostOperatingSystem } from './host-platform';
import { clearRemovalCommands, removalCommandsLeft } from './removal-commands';
import type { RemovalProcessPermit } from './removal-process-join';
import { ensureW5PrivateRuntimeDirectory } from './w5-process-file-lock';

const LOCK_FILE = /^removal-([a-f0-9]{64})\.sqlite$/;
const READ_TIMEOUT_MS = 5_000;

export interface RemovalProcessLockFile {
  readonly slot: string;
  readonly lockPath: string;
}

function errorNumber(error: unknown): number | undefined {
  const value: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'errcode')
      : undefined;
  return typeof value === 'number' ? value & 0xff : undefined;
}

function isBusy(error: unknown): boolean {
  const number = errorNumber(error);
  return number === 5 || number === 6;
}

function isNotLockFile(error: unknown): boolean {
  const number = errorNumber(error);
  return number === 11 || number === 26;
}

function hasCode(error: unknown, ...codes: readonly string[]): boolean {
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return typeof code === 'string' && codes.includes(code);
}

async function locksDirectory(dataRoot: string): Promise<string> {
  const runtime = join(dataRoot, 'runtime');
  await ensureW5PrivateRuntimeDirectory(runtime);
  const directory = join(runtime, 'locks');
  await ensureW5PrivateRuntimeDirectory(directory);
  return directory;
}

async function isPresent(lockPath: string): Promise<boolean> {
  try {
    const stat = await lstat(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
      throw new Error('Unsafe removal process lock file.');
    return true;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
}

export async function listRemovalProcessLocks(
  dataRoot: string,
): Promise<readonly RemovalProcessLockFile[]> {
  const directory = join(dataRoot, 'runtime', 'locks');
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  }
  return names.flatMap((name) => {
    const slot = LOCK_FILE.exec(name)?.[1];
    return slot === undefined
      ? []
      : [{ slot, lockPath: join(directory, name) }];
  });
}

export async function permitRemovalProcesses(
  dataRoot: string,
  slot: string,
  owner: string,
): Promise<RemovalProcessPermit | null> {
  if (!LOCK_FILE.test(`removal-${slot}.sqlite`))
    throw new Error('Invalid removal slot.');
  const lockPath = join(
    await locksDirectory(dataRoot),
    `removal-${slot}.sqlite`,
  );
  await isPresent(lockPath);
  const token = randomUUID();
  const db = new DatabaseSync(lockPath);
  try {
    if (hostOperatingSystem() !== 'win32') await chmod(lockPath, 0o600);
    db.exec('PRAGMA busy_timeout = 0; PRAGMA synchronous = FULL');
    db.exec('BEGIN EXCLUSIVE');
    if (removalCommandsLeft(lockPath)) return null;
    db.exec(
      'CREATE TABLE IF NOT EXISTS removal (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), token TEXT NOT NULL, owner TEXT NOT NULL) STRICT; DELETE FROM removal',
    );
    db.prepare('INSERT INTO removal VALUES (1, ?, ?)').run(token, owner);
    db.exec('COMMIT');
    return { lockPath, token };
  } catch (error) {
    if (isBusy(error)) return null;
    throw error;
  } finally {
    db.close();
  }
}

export function readRemovalOwner(lockPath: string): string | null {
  const db = new DatabaseSync(lockPath, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${READ_TIMEOUT_MS}`);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'removal'").get())
      return null;
    const owner = db.prepare('SELECT owner FROM removal').get()?.owner;
    return typeof owner === 'string' ? owner : null;
  } catch (error) {
    if (isNotLockFile(error)) return null;
    throw error;
  } finally {
    db.close();
  }
}

export async function endRemovalProcesses(
  lockPath: string,
): Promise<'ended' | 'running'> {
  if (!(await isPresent(lockPath))) return 'ended';
  const db = new DatabaseSync(lockPath);
  try {
    db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
    if (removalCommandsLeft(lockPath)) return 'running';
    db.exec('DROP TABLE IF EXISTS removal; COMMIT');
  } catch (error) {
    if (isBusy(error)) return 'running';
    if (!isNotLockFile(error)) throw error;
    if (removalCommandsLeft(lockPath)) return 'running';
  } finally {
    db.close();
  }
  return 'ended';
}

export async function clearRemovalProcessLock(lockPath: string): Promise<void> {
  try {
    clearRemovalCommands(lockPath);
    await rm(lockPath, { force: true });
  } catch (error) {
    if (!hasCode(error, 'EBUSY', 'EPERM', 'EACCES')) throw error;
  }
}
