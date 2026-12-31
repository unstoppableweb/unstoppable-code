import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  currentRenameRetryExhaustedSeq,
  waitForWindowsRenameRetry,
} from './rename-replacing';

import {
  backupPathError,
  createNamespaceBackupRecord,
  validateNamespaceBackupRecord,
  type NamespaceBackupRecord,
} from '../storage/backup-record';
import {
  StorageRowOwnerError,
  backupRecordReference,
  decideRowWrite,
  namespaceBackupRecordPath,
  ownerFlipRecordErrors,
  ownerFlipRecordPath,
  parseOwnerFlipRecord,
  type OwnerFlipRecord,
  type OwnerFlipRecordRead,
} from '../storage/owner-records';
import { STORAGE_OWNERSHIP } from '../storage/storage-ownership.generated';
import type {
  StorageOwnershipRow,
  StorageTransitionOwner,
  StorageWriterPrincipal,
} from '../storage/writer-authority';

/*
 * The owner records of a storage row on disk (CAN-7690). Readers run in
 * every writer of a row before it writes. The two writers are dormant: the
 * activation that moves a row and the restore that returns it call them.
 */

function hostPath(dataRoot: string, relative: string): string {
  return join(dataRoot, ...relative.split(posix.sep));
}

/** The host path of a row's owner_flip record under `dataRoot`. */
export function ownerFlipRecordFile(
  dataRoot: string,
  namespaceId: string,
): string {
  return hostPath(dataRoot, ownerFlipRecordPath(namespaceId));
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === 'object'
    ? Reflect.get(error, 'code')
    : undefined;
}

/**
 * The lstat of `relative` (a checked data-root-relative path) below
 * `dataRoot`, walking only what a record's writer makes: folders, then the
 * entry. A link on the way is `undefined`, so nothing elsewhere can stand
 * in. Throws what lstat does.
 */
async function lstatBelow(
  dataRoot: string,
  relative: string,
): Promise<Stats | undefined> {
  let at = dataRoot;
  let stats: Stats | undefined;
  for (const part of relative.split(posix.sep)) {
    if (stats && !stats.isDirectory()) return undefined;
    at = join(at, part);
    stats = await lstat(at);
  }
  return stats;
}

/** A row's owner record; a missing file is `absent`, anything else fails closed. */
export async function readOwnerFlipRecord(
  dataRoot: string,
  namespaceId: string,
): Promise<OwnerFlipRecordRead> {
  let text: string;
  try {
    if (
      !(await lstatBelow(dataRoot, ownerFlipRecordPath(namespaceId)))?.isFile()
    )
      return {
        kind: 'unreadable',
        reason: 'The owner record is not a regular file inside the data root.',
      };
    text = await readFile(ownerFlipRecordFile(dataRoot, namespaceId), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'absent' };
    return {
      kind: 'unreadable',
      reason: `The owner record could not be read (${String(errorCode(error))}).`,
    };
  }
  const read = parseOwnerFlipRecord(text, namespaceId);
  if (read.kind === 'record')
    await warnIfCitedBackupMissing(dataRoot, read.record);
  return read;
}

const checkedBackups = new Set<string>();

/**
 * Logs, once per process, a record naming a non-legacy owner (the one an
 * activation writes; owner records carry no state field) whose cited backup
 * record, or the copy it names, is gone. The read is unchanged: the recorded
 * owner keeps writing (CAN-4735 gate 8b). Fixed text: no path or content.
 */
async function warnIfCitedBackupMissing(
  dataRoot: string,
  record: OwnerFlipRecord,
): Promise<void> {
  const key = `${dataRoot}\0${record.backupRecord}`;
  if (record.toOwner === 'legacy' || checkedBackups.has(key)) return;
  checkedBackups.add(key);
  if (!(await citedBackupPresent(dataRoot, record)))
    // eslint-disable-next-line no-console -- logged only; the read is unchanged
    console.warn(
      `Owner record for ${record.namespaceId}: the cited backup is missing.`,
    );
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

async function citedBackupPresent(
  dataRoot: string,
  record: OwnerFlipRecord,
): Promise<boolean> {
  try {
    const path = namespaceBackupRecordPath(record.namespaceId);
    if (!(await lstatBelow(dataRoot, path))?.isFile()) return false;
    const backup: unknown = JSON.parse(
      await readFile(hostPath(dataRoot, path), 'utf8'),
    );
    const backupPath = field(backup, 'backupPath');
    const digest = field(field(backup, 'verifiedBy'), 'digest');
    // The writer's own path check: no backslash, colon or dot segment, so
    // the walk can't step out of the data root on any host.
    if (
      typeof backupPath !== 'string' ||
      typeof digest !== 'string' ||
      backupPathError(backupPath) !== undefined
    )
      return false;
    const copy = await lstatBelow(dataRoot, backupPath);
    return (
      record.backupRecord ===
        backupRecordReference(record.namespaceId, digest) &&
      (copy?.isFile() === true || copy?.isDirectory() === true)
    );
  } catch {
    return false;
  }
}

/**
 * Refuses, before any byte is written, a write by `writer` to a row whose
 * owner record names another owner or can't be read. The one check every
 * writer of a row that moves runs, the daemon's included.
 */
export async function assertRowWritable(
  dataRoot: string,
  namespaceId: string,
  writer: StorageWriterPrincipal,
): Promise<void> {
  const decision = decideRowWrite(
    await readOwnerFlipRecord(dataRoot, namespaceId),
    writer,
  );
  if (!decision.allowed) throw new StorageRowOwnerError(namespaceId, decision);
}

export type OwnerRecordWriteErrorCode =
  | 'BACKUP_RECORD_INVALID'
  | 'BACKUP_RECORD_MISSING'
  | 'FLUSH_UNCONFIRMED'
  | 'OWNER_RECORD_INVALID';

export class OwnerRecordWriteError extends Error {
  public readonly code: OwnerRecordWriteErrorCode;

  public constructor(code: OwnerRecordWriteErrorCode, message: string) {
    super(message);
    this.name = 'OwnerRecordWriteError';
    this.code = code;
  }
}

export interface OwnerRecordWriteOptions {
  /** The host's folder flush: its secure-files port's `syncDirectory`. */
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  /** Trusted host proof that a path is outside every checkout. */
  readonly isOutsideCheckouts: (dataRootRelativePath: string) => boolean;
  /** The ownership rows records are checked against. */
  readonly ownership?: readonly StorageOwnershipRow[];
  /** Host operating system for Windows transient rename retries. */
  readonly platform?: string | null;
}

async function assertRecordPathLinkFree(
  dataRoot: string,
  targetPath: string,
): Promise<void> {
  const resolvedRoot = resolve(dataRoot);
  const resolvedTarget = resolve(targetPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('Storage record path escapes the data root.');
  }
  if (rel === '') return;
  let cursor = resolvedRoot;
  for (const segment of rel.split(sep)) {
    cursor = join(cursor, segment);
    try {
      const stats = await lstat(cursor);
      if (stats.isSymbolicLink()) {
        throw new Error('Storage record path contains a symbolic link.');
      }
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
  }
}

/**
 * Installs `text` at `path` under `dataRoot` atomically and durably,
 * creating its folder. Every folder from the record's up to the data root is
 * flushed into its parent each time, created by this call or not, so a crash
 * can't lose the record with its folder, even after an earlier call failed
 * before its own flushes.
 */
async function installDurably(
  dataRoot: string,
  path: string,
  text: string,
  syncDirectory: OwnerRecordWriteOptions['syncDirectory'],
  platform?: string | null,
): Promise<void> {
  const folder = dirname(path);
  await mkdir(folder, { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  let stagedIdentity: { readonly dev: bigint; readonly ino: bigint };
  const handle = await open(temporary, 'wx');
  try {
    await handle.writeFile(text);
    await handle.sync();
    const stats = await handle.stat({ bigint: true });
    stagedIdentity = { dev: stats.dev, ino: stats.ino };
  } catch (error) {
    await handle.close();
    await rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  // The caller names the host (from its injected platform); an unnamed host
  // never retries, matching `writeAnnotationStateText`.
  const retryOptions = { platform: platform ?? null };
  let installed = false;
  try {
    for (let attempt = 1; ; attempt += 1) {
      await assertRecordPathLinkFree(dataRoot, path);
      const stagingStats = await lstat(temporary, { bigint: true });
      if (
        stagingStats.isSymbolicLink() ||
        !stagingStats.isFile() ||
        (stagedIdentity.ino !== BigInt(0) &&
          stagingStats.ino !== BigInt(0) &&
          (stagingStats.dev !== stagedIdentity.dev ||
            stagingStats.ino !== stagedIdentity.ino))
      ) {
        throw new Error('Storage record staging file identity changed.');
      }
      const beforeSeq = currentRenameRetryExhaustedSeq();
      try {
        await rename(temporary, path);
        installed = true;
        break;
      } catch (error) {
        if (
          !(await waitForWindowsRenameRetry(
            error,
            attempt,
            retryOptions,
            beforeSeq,
          ))
        ) {
          throw error;
        }
      }
    }
  } catch (error) {
    if (!installed) {
      try {
        await assertRecordPathLinkFree(dataRoot, folder);
        await rm(temporary, { force: true });
      } catch {
        // Ignore cleanup failure or a parent replaced by a symlink.
      }
    }
    throw error;
  }
  const flush = async (at: string): Promise<void> => {
    if ((await syncDirectory(at)) !== 'flushed')
      throw new OwnerRecordWriteError('FLUSH_UNCONFIRMED', 'Not flushed.');
  };
  await flush(folder);
  const root = resolve(dataRoot);
  for (
    let at = resolve(folder);
    at !== root && at !== dirname(at);
    at = dirname(at)
  )
    await flush(dirname(at));
}

/**
 * Keeps a row's verified backup record at its fixed path, so an owner_flip
 * record can cite it. Dormant: the activation that moves a row calls it.
 */
export async function persistNamespaceBackupRecord(
  dataRoot: string,
  record: NamespaceBackupRecord,
  options: OwnerRecordWriteOptions,
): Promise<void> {
  const verified = createNamespaceBackupRecord(record, {
    rows: options.ownership ?? STORAGE_OWNERSHIP,
    isOutsideCheckouts: options.isOutsideCheckouts,
  });
  await installDurably(
    dataRoot,
    hostPath(dataRoot, namespaceBackupRecordPath(verified.namespaceId)),
    `${JSON.stringify(verified, null, 2)}\n`,
    options.syncDirectory,
    options.platform,
  );
}

export interface OwnerFlipInput {
  readonly namespaceId: string;
  readonly fromOwner: StorageTransitionOwner;
  readonly toOwner: StorageTransitionOwner;
  readonly workPackage: string;
  /** The verifiedBy digest of the backup record this change was gated on. */
  readonly backupDigest: string;
  readonly flippedAt: string;
}

async function persistedBackup(
  dataRoot: string,
  namespaceId: string,
  options: OwnerRecordWriteOptions,
): Promise<NamespaceBackupRecord> {
  let text: string;
  try {
    text = await readFile(
      hostPath(dataRoot, namespaceBackupRecordPath(namespaceId)),
      'utf8',
    );
  } catch {
    throw new OwnerRecordWriteError(
      'BACKUP_RECORD_MISSING',
      `${namespaceId} has no verified backup record.`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  const result = validateNamespaceBackupRecord(value, {
    rows: options.ownership ?? STORAGE_OWNERSHIP,
    isOutsideCheckouts: options.isOutsideCheckouts,
  });
  if (!result.ok || result.record.namespaceId !== namespaceId)
    throw new OwnerRecordWriteError(
      'BACKUP_RECORD_INVALID',
      `${namespaceId}'s backup record is not valid.`,
    );
  return result.record;
}

/**
 * Records a row's new owner, citing the verified backup record it was gated
 * on. Refuses, writing nothing, unless that row's persisted backup record is
 * valid and is the one `backupDigest` names. Dormant: the activation that
 * moves a row and the restore that returns it call it.
 */
export async function writeOwnerFlipRecord(
  dataRoot: string,
  input: OwnerFlipInput,
  options: OwnerRecordWriteOptions,
): Promise<OwnerFlipRecord> {
  const backup = await persistedBackup(dataRoot, input.namespaceId, options);
  if (backup.verifiedBy.digest !== input.backupDigest)
    throw new OwnerRecordWriteError(
      'BACKUP_RECORD_INVALID',
      `${input.namespaceId}'s backup record is not the one this change cites.`,
    );
  const record: OwnerFlipRecord = {
    namespaceId: input.namespaceId,
    fromOwner: input.fromOwner,
    toOwner: input.toOwner,
    workPackage: input.workPackage,
    backupRecord: backupRecordReference(input.namespaceId, input.backupDigest),
    flippedAt: input.flippedAt,
  };
  const errors = ownerFlipRecordErrors(record, input.namespaceId);
  if (errors.length > 0)
    throw new OwnerRecordWriteError('OWNER_RECORD_INVALID', errors.join('; '));
  await installDurably(
    dataRoot,
    hostPath(dataRoot, ownerFlipRecordPath(input.namespaceId)),
    `${JSON.stringify(record, null, 2)}\n`,
    options.syncDirectory,
    options.platform,
  );
  return Object.freeze(record);
}
