import { createHash, randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';

import {
  STORAGE_OWNERSHIP,
  assertStorageWriteAllowed,
  evaluateStorageWrite,
  type StorageOwnershipRow,
  type StorageTransitionOwner,
} from '../../storage';
import {
  createNamespaceBackupRecord,
  namespaceBackupPathError,
  validateNamespaceBackupRecord,
  type NamespaceBackupRecord,
} from '../../storage/backup-record';
import {
  namespaceBackupRecordPath,
  storageRecordsFolder,
  type OwnerFlipRecord,
} from '../../storage/owner-records';
import {
  copyFileSet,
  fileSetDigest,
  fileSetManifest,
  isOccupied,
  resolveInsideDataRoot,
  syncFile,
  whenMissing,
} from '../file-set-backup';
import {
  persistNamespaceBackupRecord,
  readOwnerFlipRecord,
  writeOwnerFlipRecord,
} from '../storage-records';
import {
  isDaemonAnnotationScope,
  readIndexedProjects,
} from './daemon-writer-row';
import {
  keepVersionOneAnnotationStateCopy,
  withAnnotationStateLock,
  writeAnnotationStateText,
} from './state-file';

/*
 * The file_annotations owner-flip activation (CAN-4735 7b-2). Inert: under
 * the compiled rows, where the row is legacy, it returns `inert` before it
 * reads anything. Otherwise, in this order: one verified backup of every
 * state file of a scope the daemon serves, each such file rewritten at
 * version 2 (which builds from v1.24.0 refuse to write), then the owner
 * record. Unlike preferences, a failed backup stops the flip: no state file
 * changes without a copy.
 */

const NAMESPACE_ID = 'file_annotations';
const BACKUPS = 'backups/file_annotations';
/** Only a saved project's scope is the daemon's; `app-workspaces` stays with Electron main. */
const CONTAINER = 'workspaces';
const STATE_FILE = 'file-annotations.json';
/** Names nothing a restore would run yet: the post-flip restore entry waits on the gate-2 owner ruling. */
const ROLLBACK_MIGRATION = 'restoreFileAnnotationsBackup';
/** The activation's own copies: `owner-flip-<stamp>-<random>`. */
const OWNER_FLIP_COPY = /^owner-flip-\d{8}T\d{9}Z-[0-9a-f]{8}$/;

export interface FileAnnotationsOwnerFlipOptions {
  readonly dataRoot: string;
  /** Trusted composition only; defaults to the compiled ownership rows. */
  readonly ownership?: readonly StorageOwnershipRow[];
  /**
   * Host fact: labels of live processes on this data root that may still
   * write annotations themselves. Any defers the flip; so does a failure to
   * list them.
   */
  readonly preFlipWriters: () => Promise<readonly string[]>;
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  /** Host fact: a file flush needs a handle opened for writing (Windows). */
  readonly flushRequiresWriteHandle: boolean;
  readonly clock?: () => number;
  readonly log: { error(message: string, error: unknown): void };
}

/** Every outcome but these leaves the daemon's annotation writes closed. */
const WRITES_OPEN: ReadonlySet<string> = new Set(['active', 'activated']);

export type FileAnnotationsOwnerFlipOutcome =
  /** The rows don't make the daemon the writer; nothing was read. */
  | { readonly kind: 'inert' }
  /** A writer from before the flip is live; nothing was written. */
  | { readonly kind: 'deferred'; readonly peers: readonly string[] }
  /** An earlier launch recorded the daemon as the owner. */
  | { readonly kind: 'active' }
  /** The owner record names another owner, as a rollback leaves it. */
  | { readonly kind: 'owned-elsewhere'; readonly owner: StorageTransitionOwner }
  | { readonly kind: 'record-unreadable'; readonly reason: string }
  | {
      readonly kind: 'activated';
      readonly backup: NamespaceBackupRecord;
      readonly record: OwnerFlipRecord;
    }
  /**
   * Not finished; the next launch retries. After `backup` no state file
   * changed; after `envelope` or `record` the backup is persisted.
   */
  | {
      readonly kind: 'pending';
      readonly step: 'backup' | 'envelope' | 'record';
      readonly error: unknown;
    };

/** Whether the daemon may serve annotation writes after `outcome`. */
export function opensFileAnnotationWrites(
  outcome: FileAnnotationsOwnerFlipOutcome,
): boolean {
  return (
    WRITES_OPEN.has(outcome.kind) ||
    (outcome.kind === 'pending' && outcome.step !== 'backup')
  );
}

function hostPath(root: string, relative: string): string {
  return join(root, ...relative.split(posix.sep));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Trusted proof for the record: only the activation's own copies, never inside a checkout. */
function isOwnCopy(dataRootRelativePath: string): boolean {
  return (
    posix.dirname(dataRootRelativePath) === BACKUPS &&
    OWNER_FLIP_COPY.test(posix.basename(dataRootRelativePath))
  );
}

interface StateFile {
  /** Data-root-relative: `<container>/<workspace>/worktree-data/<worktree>/file-annotations.json`. */
  readonly path: string;
  /** Inside the copy: `<container>/<workspace>/<worktree>.json`. */
  readonly copy: string;
}

/**
 * A real folder's subfolders, never following a link: a linked entry is left
 * out, and so is a `path` that is missing, a link or not a folder. A scope
 * left out keeps no flipped file, and the daemon's host refuses it (gate
 * item 7).
 */
async function subfolders(path: string): Promise<string[]> {
  const stats = await lstat(path).catch(whenMissing(undefined));
  if (stats === undefined || !stats.isDirectory()) return [];
  // Each entry describes itself, so a link is never a directory here.
  return (await readdir(path, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Whether the daemon serves each project; a linked or unreadable index refuses the scan. */
async function indexedProjects(
  dataRoot: string,
): Promise<(projectId: string) => boolean> {
  const indexed = await readIndexedProjects(dataRoot);
  if (indexed === undefined)
    throw new Error('The workspace index is linked or unreadable.');
  // A project the daemon can't select is left alone, like an unlisted scope.
  return (projectId) => indexed(projectId) === 'served';
}

/**
 * Every state file of a scope the daemon serves. A Bot's, the app's own and
 * an unlisted scope stay with Electron main at version 1, as does a worktree
 * whose folder or state file is a link.
 */
async function stateFiles(dataRoot: string): Promise<StateFile[]> {
  const root = join(dataRoot, CONTAINER);
  const stats = await lstat(root).catch(whenMissing(undefined));
  if (stats !== undefined && !stats.isDirectory())
    throw new Error(`${root} is not a folder.`);
  const indexed = await indexedProjects(dataRoot);
  const found: StateFile[] = [];
  for (const workspace of await subfolders(root)) {
    if (!isDaemonAnnotationScope(workspace, indexed(workspace))) continue;
    for (const worktree of await subfolders(
      join(root, workspace, 'worktree-data'),
    )) {
      const path = `${CONTAINER}/${workspace}/worktree-data/${worktree}/${STATE_FILE}`;
      const file = await lstat(hostPath(dataRoot, path)).catch(
        whenMissing(undefined),
      );
      if (file === undefined || !file.isFile()) continue;
      // Five folders deep under backups/, inside CAN-7924's deny rules
      // for agent writes; mirroring the source tree would be seven.
      found.push({ path, copy: `${CONTAINER}/${workspace}/${worktree}.json` });
    }
  }
  return found;
}

/** The stored version of a state file, or undefined when it isn't a readable one. */
async function storedVersion(
  dataRoot: string,
  file: StateFile,
): Promise<unknown> {
  const text = await readFile(hostPath(dataRoot, file.path), 'utf8').catch(
    whenMissing(null),
  );
  if (text === null) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value.version : undefined;
  } catch {
    return undefined;
  }
}

async function persistedBackupRecord(dataRoot: string): Promise<unknown> {
  const text = await readFile(
    hostPath(dataRoot, namespaceBackupRecordPath(NAMESPACE_ID)),
    'utf8',
  ).catch(whenMissing(null));
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The persisted record, when it names one of this activation's copies and that copy still matches it. */
async function verifiedPersistedBackup(
  dataRoot: string,
  rows: readonly StorageOwnershipRow[],
): Promise<NamespaceBackupRecord | undefined> {
  const result = validateNamespaceBackupRecord(
    await persistedBackupRecord(dataRoot),
    { rows, isOutsideCheckouts: isOwnCopy },
  );
  if (!result.ok || !isOwnCopy(result.record.backupPath)) return undefined;
  const copy = await fileSetManifest(
    await resolveInsideDataRoot(dataRoot, result.record.backupPath),
  );
  return copy.kind === 'directory' &&
    fileSetDigest(copy) === result.record.verifiedBy.digest
    ? result.record
    : undefined;
}

/** Removes the activation's copies other than `cited`, as a crash or an earlier attempt leaves them. Best effort. */
async function discardUncitedCopies(
  dataRoot: string,
  cited: string,
): Promise<void> {
  for (const name of await readdir(hostPath(dataRoot, BACKUPS)).catch(() => []))
    if (name.startsWith('owner-flip-') && `${BACKUPS}/${name}` !== cited)
      await rm(hostPath(dataRoot, `${BACKUPS}/${name}`), {
        recursive: true,
        force: true,
      }).catch(() => undefined);
}

/**
 * T8 for the file_annotations row: unless the owner record already decides,
 * and with no writer from before the flip live, back up every state file,
 * rewrite each at version 2 and record the daemon as the owner. A restart
 * part-way repeats the steps not yet durable; once a verified backup is
 * persisted, it is the one the flip keeps.
 */
export async function activateFileAnnotationsOwnerFlip(
  options: FileAnnotationsOwnerFlipOptions,
): Promise<FileAnnotationsOwnerFlipOutcome> {
  const { dataRoot, log } = options;
  const rows: readonly StorageOwnershipRow[] =
    options.ownership ?? STORAGE_OWNERSHIP;
  const clock = options.clock ?? Date.now;
  if (!evaluateStorageWrite(NAMESPACE_ID, 'daemon', rows).allowed)
    return { kind: 'inert' };
  const owner = await readOwnerFlipRecord(dataRoot, NAMESPACE_ID);
  if (owner.kind === 'unreadable')
    return { kind: 'record-unreadable', reason: owner.reason };
  if (owner.kind === 'record') {
    if (owner.record.toOwner !== 'daemon')
      return { kind: 'owned-elsewhere', owner: owner.record.toOwner };
    await reflushRecord(options);
    return { kind: 'active' };
  }
  const peers = await options.preFlipWriters().then(
    (live) => live,
    (): readonly string[] => ['unknown'],
  );
  if (peers.length > 0) return { kind: 'deferred', peers };

  const flush = async (folder: string): Promise<void> => {
    if ((await options.syncDirectory(folder)) !== 'flushed')
      throw new Error('A folder flush was not confirmed.');
  };
  const stateWriteOptions = options.flushRequiresWriteHandle
    ? { platform: 'win32' as const }
    : undefined;
  const writes = {
    syncDirectory: options.syncDirectory,
    isOutsideCheckouts: isOwnCopy,
    ownership: rows,
    ...(options.flushRequiresWriteHandle && { platform: 'win32' }),
  };

  let files: StateFile[];
  let backup: NamespaceBackupRecord;
  let retrying = false;
  try {
    files = await stateFiles(dataRoot);
    const rewriting = (
      await Promise.all(files.map((file) => storedVersion(dataRoot, file)))
    ).includes(2);
    // An earlier attempt's verified backup is always the one kept: the files
    // may since have changed, even back to version 1 by an older build.
    const kept = await verifiedPersistedBackup(dataRoot, rows);
    // Its record may be in place without its folder flushes; make it durable
    // before any file changes.
    if (kept !== undefined) {
      const records = hostPath(dataRoot, storageRecordsFolder(NAMESPACE_ID));
      for (const at of [records, dirname(records), dataRoot]) await flush(at);
    }
    if (rewriting && kept === undefined)
      throw new Error(
        'A state file is at version 2 but no verified backup is persisted.',
      );
    retrying = kept !== undefined;
    backup = kept ?? (await backUp(options, rows, files, flush, clock, writes));
  } catch (error) {
    log.error(
      'The file annotations backup before the owner flip failed; nothing changed, writes stay closed and the next launch retries.',
      error,
    );
    return { kind: 'pending', step: 'backup', error };
  }

  try {
    assertStorageWriteAllowed(NAMESPACE_ID, 'daemon', rows);
    for (const file of files)
      await rewriteAtVersion2(
        dataRoot,
        file,
        flush,
        // A file the kept backup lacks (a link repaired since) is copied aside.
        retrying &&
          !(await isOccupied(
            hostPath(dataRoot, `${backup.backupPath}/${file.copy}`),
          )),
        stateWriteOptions,
      );
  } catch (error) {
    log.error(
      'The file annotations could not all be rewritten at version 2; the next launch retries the owner flip.',
      error,
    );
    return { kind: 'pending', step: 'envelope', error };
  }

  try {
    const row = rows.find(({ id }) => id === NAMESPACE_ID);
    const record = await writeOwnerFlipRecord(
      dataRoot,
      {
        namespaceId: NAMESPACE_ID,
        fromOwner: 'legacy',
        toOwner: 'daemon',
        workPackage: row?.workPackage ?? '',
        backupDigest: backup.verifiedBy.digest,
        flippedAt: new Date(clock()).toISOString(),
      },
      writes,
    );
    return { kind: 'activated', backup, record };
  } catch (error) {
    log.error(
      'The file annotations owner record could not be written; the next launch retries it.',
      error,
    );
    return { kind: 'pending', step: 'record', error };
  }
}

/**
 * Copies every state file into `backups/file_annotations/<name>`, verifies
 * the copy against the bytes read, restore-tests it into a scratch folder,
 * and persists its record. A failure removes the copy unless a persisted
 * record cites it.
 */
async function backUp(
  options: FileAnnotationsOwnerFlipOptions,
  rows: readonly StorageOwnershipRow[],
  files: readonly StateFile[],
  flush: (folder: string) => Promise<void>,
  clock: () => number,
  writes: Parameters<typeof persistNamespaceBackupRecord>[2],
): Promise<NamespaceBackupRecord> {
  const { dataRoot } = options;
  const writeHandle = options.flushRequiresWriteHandle;
  const createdAt = new Date(clock()).toISOString();
  const backupPath = `${BACKUPS}/owner-flip-${createdAt.replace(/[-:.]/g, '')}-${randomBytes(4).toString('hex')}`;
  const pathError = namespaceBackupPathError(backupPath, isOwnCopy);
  if (pathError !== undefined) throw new Error(pathError);
  const base = await resolveInsideDataRoot(dataRoot, backupPath);
  if (await isOccupied(base))
    throw new Error('The backup path already exists.');
  const sha256 = (bytes: Uint8Array): string =>
    createHash('sha256').update(bytes).digest('hex');
  const copied = new Map<string, Buffer>();
  try {
    await mkdir(base, { recursive: true });
    for (const file of files) {
      const statePath = hostPath(dataRoot, file.path);
      await withAnnotationStateLock(statePath, async () => {
        const bytes = await readFile(statePath).catch(whenMissing(null));
        // Removed with its worktree since it was found.
        if (bytes === null) return;
        const target = hostPath(base, file.copy);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes, { flag: 'wx' });
        await syncFile(target, writeHandle);
        copied.set(file.copy, bytes);
      });
    }
    const manifest = await fileSetManifest(base);
    if (
      manifest.kind !== 'directory' ||
      manifest.files.length !== copied.size ||
      manifest.files.some(({ path, sha256: digest }) => {
        const bytes = copied.get(path);
        return bytes === undefined || sha256(bytes) !== digest;
      })
    )
      throw new Error('The copy does not match the state files.');
    for (const folder of [...manifest.directories].reverse())
      await flush(hostPath(base, folder));
    const top = await realpath(dataRoot);
    for (let folder = base; ; folder = dirname(folder)) {
      await flush(folder);
      if (folder === top || folder === dirname(folder)) break;
    }
    const digest = fileSetDigest(manifest);

    const scratch = `${base}.restore-test`;
    try {
      await copyFileSet(base, scratch, manifest, writeHandle);
      if (fileSetDigest(await fileSetManifest(scratch)) !== digest)
        throw new Error('The restore test does not match the backup.');
    } finally {
      // Best-effort bounded cleanup so a transient Windows sharing violation
      // after the restore test already verified cannot abort the backup and
      // leave annotation writes closed until restart. Any leftover scratch
      // directory is swept on the next discardUncitedCopies pass.
      try {
        await rm(scratch, {
          recursive: true,
          force: true,
          ...(writeHandle && { maxRetries: 5, retryDelay: 50 }),
        });
      } catch (cleanupError) {
        options.log.error(
          'The file annotations restore-test scratch folder could not be removed.',
          cleanupError,
        );
      }
    }

    const record = createNamespaceBackupRecord(
      {
        namespaceId: NAMESPACE_ID,
        backupPath,
        sourceRevision: `sha256:${digest}`,
        schemaVersion:
          rows.find(({ id }) => id === NAMESPACE_ID)?.schemaVersion ?? 'none',
        createdAt,
        verifiedBy: { algorithm: 'sha256', digest },
        rollbackMigration: ROLLBACK_MIGRATION,
        restoreTestedAt: new Date(
          Math.max(clock(), Date.parse(createdAt)),
        ).toISOString(),
      },
      { rows, isOutsideCheckouts: isOwnCopy },
    );
    await persistNamespaceBackupRecord(dataRoot, record, writes);
    await discardUncitedCopies(dataRoot, backupPath);
    return record;
  } catch (error) {
    const persisted = await persistedBackupRecord(dataRoot);
    if (!isRecord(persisted) || persisted.backupPath !== backupPath)
      await rm(base, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Rewrites a version 1 state file at version 2, as it is otherwise; any other
 * file is left as it is. A file already at version 2 may be an earlier
 * attempt's rename whose folder flush failed, so its folder is flushed again.
 * With `unbacked`, the version 1 bytes are kept beside it first.
 */
async function rewriteAtVersion2(
  dataRoot: string,
  file: StateFile,
  flush: (folder: string) => Promise<void>,
  unbacked: boolean,
  writeOptions?: Parameters<typeof writeAnnotationStateText>[4],
): Promise<void> {
  const statePath = hostPath(dataRoot, file.path);
  await withAnnotationStateLock(statePath, async () => {
    const bytes = await readFile(statePath).catch(whenMissing(null));
    if (bytes === null) return;
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString('utf8'));
    } catch {
      // No build reads it; the engine keeps refusing writes to it.
      return;
    }
    if (isRecord(value) && value.version === 2) {
      await flush(dirname(statePath));
      return;
    }
    if (!isRecord(value) || value.version !== 1) return;
    if (unbacked)
      await keepVersionOneAnnotationStateCopy(
        statePath,
        bytes,
        dataRoot,
        flush,
        writeOptions,
      );
    await writeAnnotationStateText(
      statePath,
      JSON.stringify({ ...value, version: 2 }, null, 2),
      dataRoot,
      flush,
      writeOptions,
    );
  });
}

/** An earlier launch's record may be in place without its folder flushes. Best effort: the record decides either way. */
async function reflushRecord(
  options: Pick<
    FileAnnotationsOwnerFlipOptions,
    'dataRoot' | 'syncDirectory' | 'log'
  >,
): Promise<void> {
  const folder = hostPath(options.dataRoot, storageRecordsFolder(NAMESPACE_ID));
  try {
    for (const at of [folder, dirname(folder), options.dataRoot])
      if ((await options.syncDirectory(at)) !== 'flushed')
        throw new Error('A folder flush was not confirmed.');
  } catch (error) {
    options.log.error(
      'The file annotations owner record could not be flushed again.',
      error,
    );
  }
}
