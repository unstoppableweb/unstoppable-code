/**
 * Adapted from https://github.com/vercel-labs/skills
 * Original source: MIT License
 * https://github.com/vercel-labs/skills/blob/main/src/skill-lock.ts
 */

import * as fs from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import * as path from 'node:path';
import type { SkillLockFile, SkillLockEntry, SourceMetadata } from './types';
import {
  getSkillsLockFilePath,
  getSkillsRootDir,
  getSourceDir,
  getSourceMetadataPath,
  getSkillDir,
  deriveSourceId,
} from './paths';
import { isStorageOutcomeUnknownError } from '../../../storage';
import { isErrnoException } from '../../type-guards';
import { SKILL_LOCK_VERSION as LOCK_VERSION } from '../skill-lock-read';
import { ownsSkillStoreMaintenance } from './skill-mutations';
import {
  fetchGitHubTree,
  getGitHubToken,
  logMainProcessWarn,
  writeFileAtomically,
  writeFileAtomicallySync,
} from './host';

export function getLockKey(sourceId: string, skillName: string): string {
  return `${sourceId}/${skillName}`;
}

export function parseLockKey(key: string): {
  sourceId: string;
  skillName: string;
} {
  const lastSlash = key.lastIndexOf('/');
  if (lastSlash === -1) {
    throw new Error(`Invalid lock key (no separator): ${key}`);
  }
  return {
    sourceId: key.substring(0, lastSlash),
    skillName: key.substring(lastSlash + 1),
  };
}

export class SkillLockFileError extends Error {
  constructor(
    readonly code: 'newer' | 'migration-conflict' | 'migration-failed',
    message: string,
  ) {
    super(message);
    this.name = 'SkillLockFileError';
  }
}

export type SkillLockRead =
  | { status: 'ok' | 'missing'; stored: Record<string, unknown> }
  | { status: 'damaged' }
  | { status: 'refused'; error: SkillLockFileError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasEntryFields(
  value: unknown,
): value is Omit<SkillLockEntry, 'sourceId'> {
  return (
    isRecord(value) &&
    typeof value.source === 'string' &&
    (value.sourceType === 'github' ||
      value.sourceType === 'local' ||
      value.sourceType === 'url')
  );
}

function migrationFailed(error: unknown): SkillLockFileError {
  return error instanceof SkillLockFileError
    ? error
    : new SkillLockFileError(
        'migration-failed',
        `The version 1 skills lock could not be migrated and was kept: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
}

type LockMigrationMode = 'async' | 'sync' | 'none';

const uncommittedMigration = (): SkillLockRead => ({
  status: 'refused',
  error: migrationFailed(
    new Error('The version 1 skills lock migration has not committed.'),
  ),
});

export function readLockFileStatus(): SkillLockRead {
  return readLockFileStatusInternal('async');
}

function readLockFileStatusInternal(mode: LockMigrationMode): SkillLockRead {
  if (pendingMigration)
    return mode === 'none'
      ? uncommittedMigration()
      : { status: 'ok', stored: pendingMigration.skills };
  let raw: string;
  try {
    raw = readLockText();
  } catch (error) {
    return isErrnoException(error) && error.code === 'ENOENT'
      ? { status: 'missing', stored: {} }
      : { status: 'damaged' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'damaged' };
  }
  if (!isRecord(parsed)) return { status: 'damaged' };
  if (typeof parsed.version === 'number' && parsed.version > LOCK_VERSION) {
    return {
      status: 'refused',
      error: new SkillLockFileError(
        'newer',
        'The skills lock is from a newer version and was not changed.',
      ),
    };
  }
  if (!isRecord(parsed.skills)) return { status: 'damaged' };
  if (parsed.version === 1) {
    if (mode === 'none') return uncommittedMigration();
    if (!ownsSkillStoreMaintenance())
      return {
        status: 'refused',
        error: migrationFailed(
          new Error('The version 1 skills lock is waiting for its migration.'),
        ),
      };
    try {
      const migrated = migrateV1Lock(parsed.skills, raw, mode === 'sync');
      return migrated === null
        ? readLockFileStatusInternal('none')
        : { status: 'ok', stored: migrated };
    } catch (error) {
      return { status: 'refused', error: migrationFailed(error) };
    }
  }
  if (parsed.version !== LOCK_VERSION) return { status: 'damaged' };
  return { status: 'ok', stored: parsed.skills };
}

interface PendingMigration {
  skills: Record<string, SkillLockEntry>;
  v1Raw: string;
  backupPath: string;
  skipped: boolean;
  sources: Map<string, SourceMetadata>;
  flushed: Promise<boolean>;
}
let pendingMigration: PendingMigration | undefined;
let migrationCommitted: Promise<void> = Promise.resolve();

export function readSettledLockStatusSync(): SkillLockRead {
  return readLockFileStatusInternal('none');
}

export async function readCommittedLockStatus(): Promise<SkillLockRead> {
  const initial = readLockFileStatus();
  await migrationCommitted;
  if (pendingMigration) return uncommittedMigration();
  if (initial.status === 'refused') return initial;
  return readSettledLockStatusSync();
}

export function skillLockMigrationSettled(): Promise<void> {
  return migrationCommitted;
}

function migrateV1Lock(
  v1Skills: Record<string, unknown>,
  v1Raw: string,
  sync = false,
): Record<string, SkillLockEntry> | null {
  const rootDir = getSkillsRootDir();
  const moves: Array<{ oldDir: string; newDir: string; sourceId: string }> = [];
  const sources = new Map<string, SourceMetadata>();
  const skills: Record<string, SkillLockEntry> = {};

  let skipped = false;
  for (const [skillName, entry] of Object.entries(v1Skills)) {
    if (
      skillName.includes('/') ||
      skillName.includes('\\') ||
      skillName === '..' ||
      skillName.includes('..' + path.sep)
    ) {
      skipped = true;
      continue;
    }
    if (!hasEntryFields(entry)) {
      throw new Error(`Unreadable version 1 entry ${skillName}`);
    }
    const sourceId = deriveSourceId(entry.sourceType, entry.source);
    const metadataPath = getSourceMetadataPath(sourceId);
    if (getSkillDir(sourceId, skillName) === metadataPath) {
      logMainProcessWarn(
        `[skills] Version 1 skill ${skillName} was not migrated: its name is reserved`,
      );
      if (fs.statSync(metadataPath, { throwIfNoEntry: false })?.isDirectory())
        moves.push({
          oldDir: metadataPath,
          newDir: path.join(rootDir, skillName),
          sourceId,
        });
      skipped = true;
      continue;
    }
    moves.push({
      oldDir: path.join(rootDir, skillName),
      newDir: getSkillDir(sourceId, skillName),
      sourceId,
    });
    if (!sources.has(sourceId)) {
      const metadata: SourceMetadata = {
        type: entry.sourceType,
        sourceId,
        url: entry.sourceUrl,
      };
      if (entry.sourceType === 'github') {
        const [owner, repo] = entry.source.split('/');
        metadata.owner = owner;
        metadata.repo = repo;
      }
      sources.set(sourceId, metadata);
    }
    skills[getLockKey(sourceId, skillName)] = { ...entry, sourceId };
  }

  const conflict = moves.find(
    ({ oldDir, newDir }) => fs.existsSync(oldDir) && fs.existsSync(newDir),
  );
  if (conflict) {
    throw new SkillLockFileError(
      'migration-conflict',
      `Both ${conflict.oldDir} and ${conflict.newDir} exist, so the version 1 skills lock was kept.`,
    );
  }

  for (const sourceId of sources.keys()) {
    fs.mkdirSync(getSourceDir(sourceId), { recursive: true });
  }
  for (const { oldDir, newDir } of moves) {
    try {
      fs.renameSync(oldDir, newDir);
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
    }
  }
  const backupPath = `${getSkillsLockFilePath()}.v1`;
  if (sync) {
    pendingMigration = {
      skipped,
      skills,
      v1Raw,
      backupPath,
      sources,
      flushed: Promise.resolve(true),
    };
    return finishPendingMigration() ? skills : null;
  }
  const flushed = Promise.allSettled([
    readFile(backupPath, 'utf-8').then(
      (text) => text === v1Raw || writeDurablyAsync(backupPath, v1Raw),
      () => writeDurablyAsync(backupPath, v1Raw),
    ),
    ...[...sources].map(([sourceId, metadata]) =>
      writeDurablyAsync(
        getSourceMetadataPath(sourceId),
        JSON.stringify(metadata, null, 2),
      ),
    ),
  ]).then((results) => {
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) {
      logMainProcessWarn(
        '[skills] The version 1 skills lock was kept',
        failed.reason,
      );
      return null;
    }
    return results.every(
      (result) => result.status === 'fulfilled' && result.value,
    );
  });
  const migration: PendingMigration = {
    skipped,
    skills,
    v1Raw,
    backupPath,
    sources,
    flushed: flushed.then((confirmed) => confirmed === true),
  };
  pendingMigration = migration;
  migrationCommitted = flushed.then(async (confirmed) => {
    if (pendingMigration !== migration) return;
    const current = await readFile(getSkillsLockFilePath(), 'utf-8').catch(
      () => null,
    );
    if (pendingMigration !== migration) return;
    pendingMigration = undefined;
    if (confirmed === null) return;
    if (current !== v1Raw) return abandonMigration();
    await commitV2Lock(skills, confirmed && !skipped, backupPath);
  });
  return skills;
}

function readLockText(): string {
  return fs.readFileSync(getSkillsLockFilePath(), 'utf-8');
}

function lockStillV1(v1Raw: string): boolean {
  try {
    return readLockText() === v1Raw;
  } catch {
    return false;
  }
}

function abandonMigration(): void {
  logMainProcessWarn(
    '[skills] The skills lock changed during its version 1 migration; the migration was abandoned',
  );
}

async function commitV2Lock(
  skills: Record<string, SkillLockEntry>,
  confirmed: boolean,
  backupPath: string,
): Promise<void> {
  try {
    if (writeLockFile(skills) && confirmed)
      await rm(backupPath, { force: true });
  } catch (error) {
    logMainProcessWarn('[skills] The version 1 skills lock was kept', error);
  }
}

function finishPendingMigration(): boolean {
  const migration = pendingMigration;
  if (!migration) return true;
  pendingMigration = undefined;
  let confirmed =
    writeDurably(migration.backupPath, migration.v1Raw) && !migration.skipped;
  for (const [sourceId, metadata] of migration.sources) {
    confirmed =
      writeDurably(
        getSourceMetadataPath(sourceId),
        JSON.stringify(metadata, null, 2),
      ) && confirmed;
  }
  if (!lockStillV1(migration.v1Raw)) {
    abandonMigration();
    return false;
  }
  const lockConfirmed = writeLockFile(migration.skills);
  migrationCommitted = migration.flushed.then(async () => {
    if (!lockConfirmed || !confirmed) return;
    await rm(migration.backupPath, { force: true }).catch((error: unknown) => {
      logMainProcessWarn('[skills] The version 1 backup was kept', error);
    });
  });
  return true;
}

export function readLockFile(): SkillLockFile {
  return lockEntriesOf(readLockFileStatus());
}

export function lockEntriesOf(read: SkillLockRead): SkillLockFile {
  const stored =
    read.status === 'ok' || read.status === 'missing' ? read.stored : {};
  const skills: Record<string, SkillLockEntry> = {};
  for (const [key, entry] of Object.entries(stored)) {
    if (key.includes('/') && hasEntryFields(entry)) {
      skills[key] = { sourceId: parseLockKey(key).sourceId, ...entry };
    }
  }
  return { version: LOCK_VERSION, skills };
}

export function hasDamagedLockEntry(
  read: SkillLockRead,
  sourceId: string,
  skillName: string,
): boolean {
  if (read.status !== 'ok') return false;
  const key = getLockKey(sourceId, skillName);
  return (
    Object.prototype.hasOwnProperty.call(read.stored, key) &&
    !hasEntryFields(read.stored[key])
  );
}

function readLockStatusForWrite(): SkillLockRead {
  readLockFileStatusInternal('sync');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      finishPendingMigration();
    } catch (error) {
      return { status: 'refused', error: migrationFailed(error) };
    }
    const read = readLockFileStatusInternal('sync');
    if (!pendingMigration) return read;
  }
  return {
    status: 'refused',
    error: new SkillLockFileError(
      'migration-failed',
      'The version 1 skills lock migration did not finish, so nothing was written.',
    ),
  };
}

function readLockForWrite(): Record<string, unknown> {
  const read = readLockStatusForWrite();
  if (read.status === 'refused') throw read.error;
  if (read.status !== 'damaged') return read.stored;
  const filePath = getSkillsLockFilePath();
  fs.copyFileSync(
    filePath,
    `${filePath}.damaged-${Date.now()}`,
    fs.constants.COPYFILE_EXCL,
  );
  return {};
}

async function writeDurablyAsync(
  filePath: string,
  text: string,
): Promise<boolean> {
  try {
    await writeFileAtomically(filePath, text, {
      encoding: 'utf8',
      durable: true,
    });
    return true;
  } catch (error) {
    if (!isStorageOutcomeUnknownError(error)) throw error;
    logMainProcessWarn(
      '[skills] Skills lock installed, but its folder flush failed',
      error,
    );
    return false;
  }
}

function writeDurably(filePath: string, text: string): boolean {
  try {
    writeFileAtomicallySync(filePath, text, {
      encoding: 'utf8',
      durable: true,
    });
    return true;
  } catch (error) {
    if (!isStorageOutcomeUnknownError(error)) throw error;
    logMainProcessWarn(
      '[skills] Skills lock installed, but its folder flush failed',
      error,
    );
    return false;
  }
}

function writeLockFile(skills: Record<string, unknown>): boolean {
  const filePath = getSkillsLockFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(skills).sort()) {
    sorted[key] = skills[key];
  }
  return writeDurably(
    filePath,
    JSON.stringify({ version: LOCK_VERSION, skills: sorted }, null, 2) + '\n',
  );
}

export function assertLockWritable(): void {
  const read = readLockStatusForWrite();
  if (read.status === 'refused') throw read.error;
}

export function addLockEntries(entries: Record<string, SkillLockEntry>): void {
  const skills = readLockForWrite();
  const now = new Date().toISOString();
  for (const [key, entry] of Object.entries(entries)) {
    const previous = skills[key];
    const installedAt = isRecord(previous)
      ? typeof previous.installedAt === 'string'
        ? previous.installedAt
        : ''
      : now;
    skills[key] = { ...entry, installedAt };
  }
  writeLockFile(skills);
}

export function addLockEntry(
  sourceId: string,
  skillName: string,
  entry: SkillLockEntry,
): void {
  addLockEntries({ [getLockKey(sourceId, skillName)]: entry });
}

export function removeLockEntry(sourceId: string, skillName: string): void {
  const skills = readLockForWrite();
  delete skills[getLockKey(sourceId, skillName)];
  writeLockFile(skills);
}

export async function fetchSkillFolderHash(
  owner: string,
  repo: string,
  skillPath: string,
  branch?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    signal?.throwIfAborted();
    const token = await getGitHubToken();
    const { tree, treeSha } = await fetchGitHubTree(
      owner,
      repo,
      token,
      branch,
      signal,
    );

    if (!skillPath || skillPath === '.') {
      return treeSha ?? null;
    }

    const entry = tree.find((e) => e.type === 'tree' && e.path === skillPath);

    return entry?.sha ?? null;
  } catch {
    return null;
  }
}

export async function checkForUpdate(
  _skillName: string,
  entry: SkillLockEntry,
  signal?: AbortSignal,
): Promise<boolean> {
  const [owner, repo] = entry.source.split('/');
  if (!owner || !repo) return false;

  const currentHash = await fetchSkillFolderHash(
    owner,
    repo,
    entry.skillPath,
    undefined,
    signal,
  );

  if (!currentHash) return false;
  return currentHash !== entry.skillFolderHash;
}
