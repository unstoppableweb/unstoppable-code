import { randomBytes } from 'node:crypto';
import { readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';

import {
  STORAGE_OWNERSHIP,
  evaluateStorageWrite,
  type StorageOwnershipRow,
  type StorageTransitionOwner,
} from '../../storage';
import {
  validateNamespaceBackupRecord,
  type NamespaceBackupRecord,
} from '../../storage/backup-record';
import {
  namespaceBackupRecordPath,
  storageRecordsFolder,
  type OwnerFlipRecord,
} from '../../storage/owner-records';
import {
  persistNamespaceBackupRecord,
  readOwnerFlipRecord,
  writeOwnerFlipRecord,
} from '../storage-records';
import {
  fileSetDigest,
  fileSetManifest,
  resolveInsideDataRoot,
} from '../file-set-backup';
import { isRecord } from '../w5/commit-log/is-record';
import {
  isMissingDocumentError,
  logPreferencesWarning,
  type PreferencesLog,
} from './document';
import {
  PREFERENCES_BACKUPS_FOLDER,
  PREFERENCES_FAMILY_FILES,
  PREFERENCES_NAMESPACE_ID,
} from './family';
import { backupPreferences } from './preferences-backup';
import type { PreferencesRepository } from './repository';
import { PREFERENCES_FLIP_ENVELOPE_VERSION } from './silent-restore';

type SyncDirectory = (path: string) => Promise<'flushed' | 'unsupported'>;

export type PreferencesOwnerFlipCheckpoint =
  | 'quiesced'
  | 'backed-up'
  | 'written'
  | 'recorded';

export interface PreferencesOwnerFlipOptions<T extends object> {
  readonly dataRoot: string;
  readonly repository: Pick<
    PreferencesRepository<T>,
    'update' | 'hasPersistedState'
  >;
  readonly preFlipWriters: () => Promise<readonly string[]>;
  readonly quiesce: <R>(operation: () => Promise<R>) => Promise<R>;
  readonly isOutsideCheckouts: (dataRootRelativePath: string) => boolean;
  readonly syncDirectory: SyncDirectory;
  readonly flushRequiresWriteHandle: boolean;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly clock?: () => number;
  readonly log: PreferencesLog;
  readonly signal?: AbortSignal;
  readonly checkpoint?: (
    point: PreferencesOwnerFlipCheckpoint,
  ) => void | Promise<void>;
}

export type PreferencesOwnerFlipPendingStep = 'backup' | 'envelope' | 'record';

export type PreferencesOwnerFlipOutcome =
  | { readonly kind: 'inert' }
  | { readonly kind: 'deferred'; readonly peers: readonly string[] }
  | { readonly kind: 'active' }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'owned-elsewhere'; readonly owner: StorageTransitionOwner }
  | { readonly kind: 'record-unreadable'; readonly reason: string }
  | {
      readonly kind: 'activated';
      readonly backup: NamespaceBackupRecord;
      readonly record: OwnerFlipRecord;
    }
  | {
      readonly kind: 'pending';
      readonly step: PreferencesOwnerFlipPendingStep;
      readonly error: unknown;
    };

function hostPath(root: string, relative: string): string {
  return join(root, ...relative.split(posix.sep));
}

async function storedPrimary(
  dataRoot: string,
): Promise<'absent' | 'version-2' | 'other'> {
  let text: string;
  try {
    text = await readFile(join(dataRoot, 'preferences.json'), 'utf8');
  } catch (error) {
    if (isMissingDocumentError(error)) return 'absent';
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) &&
      parsed.version === PREFERENCES_FLIP_ENVELOPE_VERSION
      ? 'version-2'
      : 'other';
  } catch {
    return 'other';
  }
}

const OWNER_FLIP_COPY = /^owner-flip-\d{8}T\d{9}Z-[0-9a-f]{8}$/;

type PersistedBackup =
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'record'; readonly value: Record<string, unknown> };

async function persistedBackup(dataRoot: string): Promise<PersistedBackup> {
  let text: string;
  try {
    text = await readFile(
      hostPath(dataRoot, namespaceBackupRecordPath(PREFERENCES_NAMESPACE_ID)),
      'utf8',
    );
  } catch (error) {
    return isMissingDocumentError(error)
      ? { kind: 'absent' }
      : { kind: 'unreadable' };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed)
      ? { kind: 'record', value: parsed }
      : { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
  }
}

async function persistedBackupPath(
  dataRoot: string,
): Promise<string | undefined> {
  const persisted = await persistedBackup(dataRoot);
  return persisted.kind === 'record' &&
    typeof persisted.value.backupPath === 'string'
    ? persisted.value.backupPath
    : undefined;
}

async function unchangedBackup(
  dataRoot: string,
  rows: readonly StorageOwnershipRow[],
  isOutsideCheckouts: (dataRootRelativePath: string) => boolean,
): Promise<NamespaceBackupRecord | undefined> {
  const persisted = await persistedBackup(dataRoot);
  if (persisted.kind !== 'record') return undefined;
  const result = validateNamespaceBackupRecord(persisted.value, {
    rows,
    isOutsideCheckouts,
  });
  if (!result.ok) return undefined;
  const { record } = result;
  if (
    record.namespaceId !== PREFERENCES_NAMESPACE_ID ||
    posix.dirname(record.backupPath) !== PREFERENCES_BACKUPS_FOLDER ||
    !OWNER_FLIP_COPY.test(posix.basename(record.backupPath))
  )
    return undefined;
  try {
    const copy = await fileSetManifest(
      await resolveInsideDataRoot(dataRoot, record.backupPath),
    );
    const live = await familyDigests(dataRoot);
    if (
      copy.kind !== 'directory' ||
      copy.directories.length > 0 ||
      fileSetDigest(copy) !== record.verifiedBy.digest ||
      copy.files.length !== live.size ||
      copy.files.some(({ path, sha256 }) => live.get(path) !== sha256)
    )
      return undefined;
  } catch {
    return undefined;
  }
  return record;
}

async function familyDigests(
  dataRoot: string,
): Promise<ReadonlyMap<string, string>> {
  const digests = new Map<string, string>();
  for (const name of PREFERENCES_FAMILY_FILES) {
    const manifest = await fileSetManifest(join(dataRoot, name));
    if (manifest.kind === 'directory')
      throw new Error(`${name} is a folder, not a preferences file.`);
    if (manifest.kind === 'file') digests.set(name, manifest.sha256);
  }
  return digests;
}

async function discardUncitedCopies(dataRoot: string): Promise<void> {
  const persisted = await persistedBackup(dataRoot);
  if (persisted.kind === 'unreadable') return;
  const cited =
    persisted.kind === 'record' ? persisted.value.backupPath : undefined;
  if (persisted.kind === 'record' && typeof cited !== 'string') return;
  let names: string[];
  try {
    names = await readdir(hostPath(dataRoot, PREFERENCES_BACKUPS_FOLDER));
  } catch {
    return;
  }
  for (const name of names) {
    const relative = `${PREFERENCES_BACKUPS_FOLDER}/${name}`;
    if (!OWNER_FLIP_COPY.test(name) || relative === cited) continue;
    // eslint-disable-next-line admitted-writers/no-unadmitted-write -- removes only an uncited owner-flip-* copy under backups/preferences, never a row file; remove when preferences-backup.ts discards uncited copies itself.
    await rm(hostPath(dataRoot, relative), {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  }
}

export async function activatePreferencesOwnerFlip<T extends object>(
  options: PreferencesOwnerFlipOptions<T>,
): Promise<PreferencesOwnerFlipOutcome> {
  const { dataRoot, log, repository, signal } = options;
  const rows: readonly StorageOwnershipRow[] =
    options.ownership ?? STORAGE_OWNERSHIP;
  const clock = options.clock ?? Date.now;
  if (!evaluateStorageWrite(PREFERENCES_NAMESPACE_ID, 'daemon', rows).allowed)
    return { kind: 'inert' };
  const owner = await readOwnerFlipRecord(dataRoot, PREFERENCES_NAMESPACE_ID);
  if (owner.kind === 'unreadable')
    return { kind: 'record-unreadable', reason: owner.reason };
  if (owner.kind === 'record') {
    if (owner.record.toOwner !== 'daemon')
      return { kind: 'owned-elsewhere', owner: owner.record.toOwner };
    return (await settledBeforeStop(reflushRecord(options), signal))
      ? { kind: 'active' }
      : { kind: 'stopped' };
  }
  const readingPeers = options.preFlipWriters().then(
    (live) => live,
    (): readonly string[] => ['unknown'],
  );
  if (!(await settledBeforeStop(readingPeers, signal)))
    return { kind: 'stopped' };
  const peers = await readingPeers;
  if (peers.length > 0) return { kind: 'deferred', peers };
  const writes = {
    syncDirectory: options.syncDirectory,
    isOutsideCheckouts: options.isOutsideCheckouts,
    ownership: rows,
  };
  const checkpoint = async (
    point: PreferencesOwnerFlipCheckpoint,
  ): Promise<void> => {
    await options.checkpoint?.(point);
  };

  const backUp = async (): Promise<NamespaceBackupRecord> => {
    await discardUncitedCopies(dataRoot);
    const unchanged = await unchangedBackup(
      dataRoot,
      rows,
      options.isOutsideCheckouts,
    );
    if (unchanged !== undefined) return unchanged;
    const stamp = new Date(clock()).toISOString().replace(/[-:.]/g, '');
    const name = `owner-flip-${stamp}-${randomBytes(4).toString('hex')}`;
    const record = await backupPreferences({
      dataRoot,
      name,
      isOutsideCheckouts: options.isOutsideCheckouts,
      syncDirectory: options.syncDirectory,
      flushRequiresWriteHandle: options.flushRequiresWriteHandle,
      quiesce: (operation) => operation(),
      ownership: rows,
      clock,
    });
    try {
      await persistNamespaceBackupRecord(dataRoot, record, writes);
    } catch (error) {
      if ((await persistedBackupPath(dataRoot)) !== record.backupPath)
        // eslint-disable-next-line admitted-writers/no-unadmitted-write -- removes only this attempt's uncited copy under backups/preferences, never a row file; remove when preferences-backup.ts discards uncited copies itself.
        await rm(hostPath(dataRoot, record.backupPath), {
          recursive: true,
          force: true,
        }).catch(() => undefined);
      throw error;
    }
    return record;
  };

  const writeVersion2 = async (): Promise<void> => {
    const stored = await storedPrimary(dataRoot);
    if (stored === 'version-2') return;
    if (stored === 'absent' && !(await repository.hasPersistedState())) return;
    await repository.update(() => ({}));
    if ((await storedPrimary(dataRoot)) !== 'version-2')
      throw new Error('The preferences were not saved at envelope version 2.');
  };

  return options.quiesce(async (): Promise<PreferencesOwnerFlipOutcome> => {
    await checkpoint('quiesced');
    let backup: NamespaceBackupRecord | undefined;
    let backupError: unknown;
    try {
      backup = await backUp();
    } catch (error) {
      backupError = error;
      log.error(
        'The preferences backup before the owner flip failed; the flip proceeds and the next launch retries it.',
        error,
      );
    }
    if (backup !== undefined) await checkpoint('backed-up');
    if (signal?.aborted) return { kind: 'stopped' };
    try {
      await writeVersion2();
    } catch (error) {
      log.error(
        'The preferences could not be saved at envelope version 2; the next launch retries the owner flip.',
        error,
      );
      return { kind: 'pending', step: 'envelope', error };
    }
    await checkpoint('written');
    if (backup === undefined)
      return { kind: 'pending', step: 'backup', error: backupError };
    let record: OwnerFlipRecord;
    try {
      const row = rows.find(({ id }) => id === PREFERENCES_NAMESPACE_ID);
      record = await writeOwnerFlipRecord(
        dataRoot,
        {
          namespaceId: PREFERENCES_NAMESPACE_ID,
          fromOwner: 'legacy',
          toOwner: 'daemon',
          workPackage: row?.workPackage ?? '',
          backupDigest: backup.verifiedBy.digest,
          flippedAt: new Date(clock()).toISOString(),
        },
        writes,
      );
    } catch (error) {
      log.error(
        'The preferences owner record could not be written; the next launch retries the backup and the record.',
        error,
      );
      return { kind: 'pending', step: 'record', error };
    }
    await discardUncitedCopies(dataRoot);
    await checkpoint('recorded');
    return { kind: 'activated', backup, record };
  });
}

export async function settledBeforeStop(
  work: Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (!signal) {
    await work;
    return true;
  }
  let stop = (): void => undefined;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
    if (signal.aborted) resolve();
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    await Promise.race([work, stopped]);
    return !signal.aborted;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function reflushRecord(
  options: Pick<
    PreferencesOwnerFlipOptions<object>,
    'dataRoot' | 'syncDirectory' | 'log'
  >,
): Promise<void> {
  const folder = hostPath(
    options.dataRoot,
    storageRecordsFolder(PREFERENCES_NAMESPACE_ID),
  );
  try {
    for (const at of [folder, dirname(folder), options.dataRoot])
      if ((await options.syncDirectory(at)) !== 'flushed')
        throw new Error('A folder flush was not confirmed.');
  } catch (error) {
    logPreferencesWarning(
      options.log,
      'The preferences owner record could not be flushed again.',
      error,
    );
  }
}
