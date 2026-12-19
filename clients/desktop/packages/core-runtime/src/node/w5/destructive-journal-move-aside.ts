import { randomUUID } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import {
  LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN,
  journalSchema,
  type DestructiveRecoveryRecord,
  type LifecycleJournalEntryMatch,
  type LifecycleJournalInspection,
  type LifecycleJournalUnreadableEntry,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import type { CoreWorktreeRecoveryJournalWriteResult } from '@canopy/protocol/canopy-core';
import {
  ContainedPathRefusedError,
  resolveContainedRealPath,
  withContainedFile,
} from '../path-safety';
import { directoryStatIdentity as statIdentity } from './recorded-directory-identity';

export interface JournalMoveHost {
  dataRoot: string;
  windows?: boolean;
  rename: (
    source: string,
    target: string,
    options?: { beforeRetry: () => Promise<void> },
  ) => Promise<void>;
  flushDirectory: (path: string) => Promise<unknown>;
  warn?: (message: string, context: unknown) => void;
  /** Test-only override for the bounded entry-read cap. */
  maxReadBytes?: number;
}

interface SetAsideRecord {
  version: 1;
  operationId: string;
  workspaceId: string;
  worktreeId: string;
  revision: string;
  copies: { name: string; sha256: string; size: number }[];
}
export interface SetAsideHost extends JournalMoveHost {
  prefix: (workspaceId: string, worktreeId: string) => string;
  folder: (record: SetAsideRecord) => string;
  recordFile: string;
}

/**
 * Every failure of the move, in user-facing copy: a refusal, or `failed` and
 * `unconfirmed` for filesystem errors before and after the rename. The
 * underlying error, which names host paths, stays local.
 */
export class LifecycleJournalQuarantineRefusedError extends Error {
  constructor(
    readonly reason:
      | 'changed'
      | 'missing'
      | 'readable'
      | 'unverifiable'
      | 'failed'
      | 'unconfirmed',
    message: string,
    readonly reservationName?: string,
  ) {
    super(message);
    this.name = 'LifecycleJournalQuarantineRefusedError';
  }
}

const MAX_REPORTED_ENTRIES = 100;
const MAX_SCANNED_JOURNAL_DIR_ENTRIES = 10_000;
/**
 * Bounded ceiling for reading an entry during inspection or quarantine review.
 * Well above the 1 MiB write cap so valid legacy records over 1 MiB still read
 * as readable (matching live recovery), while preventing unbounded reads; files
 * beyond this ceiling fail closed as `oversized` (never auto-quarantined).
 */
export const MAX_JOURNAL_READ_BYTES = 16 * 1024 * 1024;
/** Aggregate byte budget across one full directory scan. */
const MAX_SCAN_TOTAL_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

const NO_FOLLOW_FLAG: number =
  'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
const NON_BLOCK_FLAG: number =
  'O_NONBLOCK' in fsConstants ? fsConstants.O_NONBLOCK : 0;
const DIRECTORY_FLAG: number =
  'O_DIRECTORY' in fsConstants ? fsConstants.O_DIRECTORY : 0;

interface VerifiedDirectory {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

/**
 * Verifies `directory` is a real non-symlink directory (contained inside
 * `dataRoot` when supplied) and anchors its `(dev, ino)` identity via an
 * `O_DIRECTORY | O_NOFOLLOW` open where supported, catching parent swaps
 * before and after directory operations.
 */
async function verifyContainedDirectory(
  dataRoot: string | undefined,
  directory: string,
  expected?: { readonly dev: number; readonly ino: number },
): Promise<VerifiedDirectory | null> {
  let target: string;
  if (dataRoot !== undefined) {
    try {
      target = await resolveContainedRealPath(dataRoot, directory);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    }
  } else {
    target = directory;
    const parentStat = await entryStats(dirname(target));
    if (
      parentStat &&
      (!parentStat.isDirectory() || parentStat.isSymbolicLink())
    )
      throw new ContainedPathRefusedError('symbolic-link');
  }
  const before = await entryStats(target);
  if (!before) return null;
  if (!before.isDirectory() || before.isSymbolicLink())
    throw new ContainedPathRefusedError('symbolic-link');
  if (DIRECTORY_FLAG !== 0) {
    let handle: FileHandle | undefined;
    try {
      handle = await open(
        target,
        fsConstants.O_RDONLY | DIRECTORY_FLAG | NO_FOLLOW_FLAG | NON_BLOCK_FLAG,
      );
      const opened = await handle.stat();
      if (!opened.isDirectory())
        throw new ContainedPathRefusedError('symbolic-link');
      if (dataRoot !== undefined)
        await resolveContainedRealPath(dataRoot, target);
      const reached = await lstat(target);
      if (opened.dev !== reached.dev || opened.ino !== reached.ino)
        throw new ContainedPathRefusedError('symbolic-link');
      if (
        expected &&
        (opened.dev !== expected.dev || opened.ino !== expected.ino)
      )
        throw new ContainedPathRefusedError('symbolic-link');
      return { path: target, dev: opened.dev, ino: opened.ino };
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return null;
      if (hasCode(error, 'ELOOP') || hasCode(error, 'ENOTDIR'))
        throw new ContainedPathRefusedError('symbolic-link');
      throw error;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
  if (expected && (before.dev !== expected.dev || before.ino !== expected.ino))
    throw new ContainedPathRefusedError('symbolic-link');
  return { path: target, dev: before.dev, ino: before.ino };
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('The journal inspection was cancelled.');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

/**
 * Reads at most `maxBytes` UTF-8 bytes from an already-open handle without
 * trusting a prior stat size (a growing file stops at `maxBytes + 1`).
 */
export async function readBoundedHandleUtf8(
  handle: FileHandle,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<
  { status: 'ok'; raw: string; bytesRead: number } | { status: 'oversized' }
> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    throwIfAborted(signal);
    const remaining = maxBytes + 1 - total;
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) {
      return {
        status: 'ok',
        raw: Buffer.concat(chunks, total).toString('utf8'),
        bytesRead: total,
      };
    }
    total += bytesRead;
    if (total > maxBytes) {
      return { status: 'oversized' };
    }
    chunks.push(
      bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead),
    );
  }
}

function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function entryKind(stat: Stats): LifecycleJournalUnreadableEntry['kind'] {
  if (stat.isSymbolicLink()) return 'other';
  if (stat.isDirectory()) return 'directory';
  return stat.isFile() ? 'file' : 'other';
}

/** Projects a host location into the contract's display-only label. */
export type LifecycleJournalLocationProjector = (path: string) => string;

/**
 * The portable label, and the default: the location relative to the data
 * folder (`<data>/w5/…`), so no host path reaches the Portal.
 */
export function portableLifecycleJournalLocationLabel(
  path: string,
  dataDir: string,
): string {
  const inside = relative(dataDir, path);
  if (!inside) return '<data>';
  const segments = inside.split(/[\\/]/);
  // Outside the data folder (no current caller): the name alone.
  if (segments[0] === '..' || isAbsolute(inside))
    return `<data>/…/${basename(path)}`;
  return `<data>/${segments.join('/')}`;
}

/**
 * The desktop host adapter's local label: the home folder becomes `~`
 * (`%USERPROFILE%` on Windows); any other location is shown as is.
 */
export function lifecycleJournalLocationLabel(
  path: string,
  home: string,
  windows: boolean,
): string {
  const separator = windows ? '\\' : '/';
  const base = home.endsWith(separator) ? home.slice(0, -1) : home;
  const fold = (value: string): string =>
    windows ? value.toLowerCase() : value;
  if (!base || !fold(path).startsWith(`${fold(base)}${separator}`)) return path;
  return `${windows ? '%USERPROFILE%' : '~'}${path.slice(base.length)}`;
}

/**
 * CAN-5335: the recognized entries every journal scanner refuses on. Writes
 * only the CAN-5024 birth-order probes, which it removes; never an entry.
 * Scans with the journal scanners' shared access, so it waits for a running
 * move and never reports an entry clear while the move puts it back.
 */
export async function inspectLifecycleJournal(
  label: LifecycleJournalLocationProjector,
  host: {
    directory: string;
    quarantine: string;
    listedSlots: () => Promise<Map<string, LifecycleJournalEntryMatch>>;
    withSharedLifecycleJournalAccess: <T>(work: () => Promise<T>) => Promise<T>;
    warn: (message: string, context: unknown) => void;
  },
): Promise<LifecycleJournalInspection> {
  const { directory, quarantine, listedSlots, warn } = host;
  const scan = await host.withSharedLifecycleJournalAccess(() =>
    scanUnreadableEntries(directory),
  );
  if (scan.status === 'directory-unreadable') {
    warn('W5 destructive lifecycle journal cannot be listed', {
      journalDirectory: directory,
      error: scan.error,
    });
    return {
      status: 'directory-unreadable',
      locationLabel: label(directory),
    };
  }
  if (!scan.entries.length)
    return {
      status: 'clear',
      locationLabel: label(directory),
    };
  // Outside the journal access: names come from the workspace index alone.
  const slots = await listedSlots();
  return {
    status: 'unreadable-entries',
    locationLabel: label(directory),
    quarantineLocationLabel: label(quarantine),
    entries: scan.entries.map((entry) => {
      const match = slots.get(entry.name);
      return match ? { ...entry, match } : entry;
    }),
  };
}

/**
 * Scans `directory` (`w5/destructive-lifecycles`) for recognized entries every
 * journal scanner refuses on. Writes only ephemeral CAN-5024 birth-order
 * probes, which it removes immediately; never creates or modifies entries.
 */
export async function scanUnreadableLifecycleJournalEntries(
  directory: string,
  options?: {
    readonly dataRoot?: string;
    readonly signal?: AbortSignal;
    readonly maxReadBytes?: number;
    /** Test-only override for the aggregate scan byte budget. */
    readonly maxScanBytes?: number;
  },
): Promise<
  | { status: 'listed'; entries: LifecycleJournalUnreadableEntry[] }
  | { status: 'directory-unreadable'; error: unknown }
> {
  return scanUnreadableEntries(directory, options);
}

async function scanUnreadableEntries(
  directory: string,
  options?: {
    readonly dataRoot?: string;
    readonly signal?: AbortSignal;
    readonly maxReadBytes?: number;
    readonly maxScanBytes?: number;
  },
): Promise<
  | { status: 'listed'; entries: LifecycleJournalUnreadableEntry[] }
  | { status: 'directory-unreadable'; error: unknown }
> {
  const signal = options?.signal;
  const dataRoot = options?.dataRoot;
  throwIfAborted(signal);
  let verifiedDir: VerifiedDirectory | null;
  try {
    verifiedDir = await verifyContainedDirectory(dataRoot, directory);
  } catch (error) {
    if (signal?.aborted) throw error;
    return { status: 'directory-unreadable', error };
  }
  if (!verifiedDir) return { status: 'listed', entries: [] };

  const names: string[] = [];
  try {
    throwIfAborted(signal);
    const dir = await opendir(verifiedDir.path);
    let rawCount = 0;
    try {
      // Confirm directory identity didn't swap before reading entries.
      const stillSame = await verifyContainedDirectory(
        dataRoot,
        directory,
        verifiedDir,
      );
      if (!stillSame) return { status: 'listed', entries: [] };
      for await (const dirent of dir) {
        throwIfAborted(signal);
        rawCount += 1;
        if (rawCount > MAX_SCANNED_JOURNAL_DIR_ENTRIES) {
          return {
            status: 'directory-unreadable',
            error: new Error('Journal directory exceeds scan entry bound.'),
          };
        }
        if (LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(dirent.name)) {
          names.push(dirent.name);
        }
      }
    } finally {
      await dir.close().catch(() => undefined);
    }
    // Reconfirm directory containment/identity after enumeration.
    const afterEnum = await verifyContainedDirectory(
      dataRoot,
      directory,
      verifiedDir,
    );
    if (!afterEnum) return { status: 'listed', entries: [] };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (hasCode(error, 'ENOENT')) return { status: 'listed', entries: [] };
    return { status: 'directory-unreadable', error };
  }

  const perFileCap = options?.maxReadBytes ?? MAX_JOURNAL_READ_BYTES;
  let remainingScanBytes =
    options?.maxScanBytes ?? Math.max(perFileCap, MAX_SCAN_TOTAL_BYTES);
  const entries: LifecycleJournalUnreadableEntry[] = [];
  for (const name of names.sort()) {
    throwIfAborted(signal);
    if (entries.length >= MAX_REPORTED_ENTRIES) break;
    const effectiveMaxBytes = Math.min(perFileCap, remainingScanBytes);
    const { state, bytesRead } = await lifecycleJournalEntryState(
      name,
      verifiedDir.path,
      {
        dataRoot,
        maxReadBytes: effectiveMaxBytes,
        signal,
      },
    );
    // Only the per-file cap classifies an entry as oversized. When the
    // aggregate budget is what cut the read short, the entry was never
    // examined: the scan is incomplete, never a verdict on a valid record.
    if (state === 'oversized' && effectiveMaxBytes < perFileCap)
      return {
        status: 'directory-unreadable',
        error: new Error('Journal scan exceeded its aggregate read budget.'),
      };
    remainingScanBytes = Math.max(0, remainingScanBytes - bytesRead);
    if (state === 'readable' || state === 'missing') continue;
    let identity;
    try {
      identity = await lifecycleJournalEntryIdentity(
        join(verifiedDir.path, name),
        verifiedDir.path,
        { dataRoot, signal, expectedParent: verifiedDir },
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      // Listable but not searchable: no entry can be examined, as the scanners report.
      return { status: 'directory-unreadable', error };
    }
    if (!identity) continue;
    // An oversized file could not be verified unreadable; mark unverifiable so
    // the card asks for manual handling and moveAside refuses it fail-closed.
    const verified = state === 'oversized' ? false : identity.verified;
    const reportedIdentity =
      verified || identity.identity.startsWith(UNVERIFIABLE_IDENTITY)
        ? identity.identity
        : `${UNVERIFIABLE_IDENTITY}${identity.identity}`;
    entries.push({
      name,
      kind: entryKind(identity.stat),
      identity: reportedIdentity,
      identityVerified: verified,
    });
  }
  return { status: 'listed', entries };
}

/** Sorts by move time; the original name stays a readable suffix. */
function quarantinedName(name: string): string {
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  return `${stamp}-${randomUUID().slice(0, 8)}-${name}`;
}

async function ensureQuarantineDirectory(
  host: JournalMoveHost,
): Promise<string> {
  const quarantine = join(host.dataRoot, 'w5/quarantined-lifecycles');
  const created = await mkdir(quarantine, { recursive: true, mode: 0o700 });
  if (created)
    for (let directory = quarantine; ; directory = dirname(directory)) {
      await host.flushDirectory(directory);
      if (directory === dirname(created)) break;
    }
  const stat = await lstat(quarantine);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error('The quarantine location is not a folder.');
  await resolveContainedRealPath(host.dataRoot, quarantine);
  return quarantine;
}

const CHANGED =
  'This record changed after you reviewed it, so it was not moved. Review it again.';

/** A replacement left the journal name and isn't confirmed back there. */
function putBackUnconfirmed(): LifecycleJournalQuarantineRefusedError {
  return new LifecycleJournalQuarantineRefusedError(
    'unconfirmed',
    'This record changed during the move, and the newer record may not be back in place. Check the quarantine folder before you continue.',
  );
}

/** CAN-5335. Called only by the store under exclusive journal access. */
export async function quarantineJournalEntry(
  host: JournalMoveHost,
  name: string,
  identity: string,
): Promise<CoreWorktreeRecoveryJournalWriteResult> {
  const progress = { renamed: false };
  try {
    return {
      digest: null,
      quarantinedName: await moveEntry(host, name, identity, progress),
    };
  } catch (error) {
    host.warn?.('W5 lifecycle journal quarantine failed', {
      name,
      renamed: progress.renamed,
      code: error instanceof Error && 'code' in error ? error.code : undefined,
      error,
    });
    const refusal =
      error instanceof LifecycleJournalQuarantineRefusedError &&
      (error.reason === 'unconfirmed' || !progress.renamed)
        ? error
        : progress.renamed
          ? new LifecycleJournalQuarantineRefusedError(
              'unconfirmed',
              "The record was moved, but saving the move couldn't be confirmed. Review it again before you continue.",
            )
          : new LifecycleJournalQuarantineRefusedError(
              'failed',
              "Couldn't move the record. It's still where it was. Try again.",
            );
    const { reason, message, reservationName } = refusal;
    return {
      digest: null,
      refusal: { reason, message, ...(reservationName && { reservationName }) },
    };
  }
}

async function moveEntry(
  host: JournalMoveHost,
  name: string,
  identity: string,
  progress: { renamed: boolean },
): Promise<string> {
  const directory = join(host.dataRoot, 'w5/destructive-lifecycles');
  let verifiedDir: VerifiedDirectory | null;
  try {
    verifiedDir = await verifyContainedDirectory(host.dataRoot, directory);
  } catch (error) {
    if (error instanceof ContainedPathRefusedError) {
      throw new LifecycleJournalQuarantineRefusedError(
        'unverifiable',
        "This record's location couldn't be confirmed, so it was not moved. Move it manually.",
      );
    }
    throw error;
  }
  if (!verifiedDir)
    throw new LifecycleJournalQuarantineRefusedError(
      'missing',
      'This record is no longer there, so nothing was moved.',
    );
  const source = join(verifiedDir.path, name);
  // Only an identity verified at review cannot match a later replacement;
  // the fresh probe also refuses a filesystem that lost birth order since.
  const current = await lifecycleJournalEntryIdentity(
    source,
    verifiedDir.path,
    {
      dataRoot: host.dataRoot,
      expectedParent: verifiedDir,
    },
  );
  if (!current)
    throw new LifecycleJournalQuarantineRefusedError(
      'missing',
      'This record is no longer there, so nothing was moved.',
    );
  if (identity.startsWith(UNVERIFIABLE_IDENTITY) || !current.verified)
    throw new LifecycleJournalQuarantineRefusedError(
      'unverifiable',
      "This record's identity couldn't be confirmed, so it was not moved. Move it manually.",
    );
  // Readable first: whatever is there now no longer refuses as unreadable.
  // An oversized entry whose readability could not be boundedly verified fails
  // closed as unverifiable so valid legacy records are never quarantined.
  const { state: entryState } = await lifecycleJournalEntryState(
    name,
    verifiedDir.path,
    {
      dataRoot: host.dataRoot,
      maxReadBytes: host.maxReadBytes,
    },
  );
  if (entryState === 'readable')
    throw new LifecycleJournalQuarantineRefusedError(
      'readable',
      'This record can be read now, so it was not moved. Try your action again.',
    );
  if (entryState === 'oversized')
    throw new LifecycleJournalQuarantineRefusedError(
      'unverifiable',
      "This record's identity couldn't be confirmed, so it was not moved. Move it manually.",
    );
  if (entryState === 'missing')
    throw new LifecycleJournalQuarantineRefusedError(
      'missing',
      'This record is no longer there, so nothing was moved.',
    );
  if (current.identity !== identity)
    throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
  const quarantine = await ensureQuarantineDirectory(host);
  const move = {
    host,
    name,
    identity,
    source,
    directory,
    quarantine,
    progress,
  };
  const destinationName = current.stat.isFile()
    ? await linkFileEntry(move, current.stat)
    : await renameEntry(move, current.stat);
  const destination = join(quarantine, destinationName);
  await host.flushDirectory(quarantine);
  await host.flushDirectory(directory);
  host.warn?.('W5 unreadable lifecycle journal entry quarantined', {
    name,
    identity,
    journalDirectory: directory,
    destination,
  });
  return destinationName;
}

export interface LifecycleJournalMoveProgress {
  renamed: boolean;
  moved?: { originalName: string; quarantinedName: string };
}

/**
 * CAN-7014: moves one readable journal file aside, bytes unchanged, when it
 * still holds exactly `contents`. The caller holds exclusive journal access.
 * Always by rename over a placeholder, never by hard link: a crash between a
 * link and its rename leaves a two-link journal, which every journal scanner
 * refuses on for the whole project. A crash here leaves at most an empty
 * placeholder in the quarantine. Returns the quarantined name.
 */
export async function setAsideReadableLifecycleJournalFile(
  host: SetAsideHost,
  name: string,
  contents: Buffer,
  progress: LifecycleJournalMoveProgress,
): Promise<string> {
  const source = await readableSetAsideSource(host, name, contents);
  const { record } = source;
  if (record.operation !== 'worktree-archive' || !record.worktreeId)
    throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
  const quarantine = await ensureQuarantineDirectory(host);
  const destinationName = await renameEntry(
    {
      name,
      host,
      identity: source.identity,
      source: source.path,
      directory: source.directory,
      quarantine,
      progress,
      contents,
      destinationPrefix: host.prefix(record.workspaceId, record.worktreeId),
    },
    source.stat,
  );
  await host.flushDirectory(quarantine);
  await host.flushDirectory(source.directory);
  host.warn?.('W5 readable lifecycle journal entry set aside', {
    name,
    identity: source.identity,
    journalDirectory: source.directory,
    destination: join(quarantine, destinationName),
  });
  return destinationName;
}

/** The journal file still holds exactly `contents`, as one link. */
async function readableSetAsideSource(
  host: JournalMoveHost,
  name: string,
  contents: Buffer,
): Promise<{
  directory: string;
  path: string;
  stat: Stats;
  identity: string;
  record: DestructiveRecoveryRecord;
}> {
  if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name))
    throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
  const directory = join(host.dataRoot, 'w5/destructive-lifecycles');
  const path = join(directory, name);
  const stat = await lstat(path).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  });
  if (!stat)
    throw new LifecycleJournalQuarantineRefusedError(
      'missing',
      'This record is no longer there, so nothing was moved.',
    );
  const identity = await lifecycleJournalEntryStatIdentity(path);
  // The identity is re-read right before and after the rename.
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    identity === null ||
    !(await readFile(path)).equals(contents)
  )
    throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
  const record = journalSchema.parse(JSON.parse(contents.toString('utf8')));
  return { directory, path, stat, identity, record };
}

async function flushFile(path: string): Promise<void> {
  const handle = await open(path, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * CAN-7284: renames in a scoped record folder that already holds `record`,
 * from a staging folder only this attempt uses, so the folder never exists
 * without its record. Sets `progress.renamed` once the folder exists. Returns
 * the folder name. Residual: on POSIX the rename replaces an empty folder of
 * the same random name.
 */
export async function createSetAsideRecordFolder(
  host: SetAsideHost,
  record: SetAsideRecord,
  progress: LifecycleJournalMoveProgress,
): Promise<string> {
  const quarantine = await ensureQuarantineDirectory(host);
  const staging = join(
    quarantine,
    `.set-aside-staging-${record.operationId}-${randomUUID()}`,
  );
  await mkdir(staging, { mode: 0o700 });
  const file = join(staging, host.recordFile);
  let renamed = false;
  try {
    await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    await flushFile(file);
    await host.flushDirectory(staging);
    const folderName = host.folder(record);
    await host.rename(staging, join(quarantine, folderName));
    renamed = true;
    progress.renamed = true;
    await host.flushDirectory(quarantine);
    return folderName;
  } finally {
    if (!renamed) await removeOwnStagingFolder(host, staging, file);
  }
}

/** Never `rm -r`: anything this attempt didn't write keeps the folder. */
async function removeOwnStagingFolder(
  host: JournalMoveHost,
  staging: string,
  file: string,
): Promise<void> {
  try {
    await unlink(file).catch((error: unknown) => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
    await rmdir(staging);
  } catch (error) {
    host.warn?.('W5 set-aside staging folder left in quarantine', {
      staging,
      error,
    });
  }
}

/**
 * CAN-7284: moves one readable archive or delete copy, bytes unchanged, into
 * its record folder under its original name. Never retries under another
 * name; a crash leaves at most an empty placeholder of that name, which the
 * next attempt removes. The caller holds exclusive journal access. Returns
 * the quarantine-relative `<folder>/<name>`.
 */
export async function moveReadableLifecycleJournalFileIntoRecord(
  host: SetAsideHost,
  folderName: string,
  name: string,
  contents: Buffer,
  progress: LifecycleJournalMoveProgress,
): Promise<string> {
  const source = await readableSetAsideSource(host, name, contents);
  if (
    (source.record.operation !== 'worktree-archive' &&
      source.record.operation !== 'worktree-delete') ||
    !source.record.worktreeId
  )
    throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
  const folder = join(host.dataRoot, 'w5/quarantined-lifecycles', folderName);
  const stat = await lstat(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error('The set-aside record folder cannot be verified.');
  await renameEntry(
    {
      name,
      host,
      identity: source.identity,
      source: source.path,
      directory: source.directory,
      quarantine: folder,
      progress,
      contents,
      recordFolder: folderName,
    },
    source.stat,
  );
  await host.flushDirectory(folder);
  await host.flushDirectory(source.directory);
  host.warn?.('W5 readable lifecycle journal entry set aside', {
    name,
    identity: source.identity,
    journalDirectory: source.directory,
    destination: join(folder, name),
  });
  return `${folderName}/${name}`;
}

interface EntryMove {
  host: JournalMoveHost;
  name: string;
  identity: string;
  source: string;
  directory: string;
  quarantine: string;
  progress: LifecycleJournalMoveProgress;
  /** Only readable Set aside binds bytes; CAN-5335 keeps its unreadable-entry checks. */
  contents?: Buffer;
  destinationPrefix?: string;
  /** CAN-7284: `quarantine` is this record folder; the exact name is claimed once. */
  recordFolder?: string;
}

/** As the result reports it: relative to the quarantine folder. */
function reportedName(move: EntryMove, destinationName: string): string {
  return move.recordFolder === undefined
    ? destinationName
    : `${move.recordFolder}/${destinationName}`;
}

async function matchesReviewedBytes(
  host: JournalMoveHost,
  path: string,
  contents: Buffer,
): Promise<boolean> {
  try {
    return (await readFile(path)).equals(contents);
  } catch (error) {
    // An unverified move needs the same cleanup or put-back as changed bytes.
    host.warn?.('W5 lifecycle journal byte verification failed', {
      path,
      error,
    });
    return false;
  }
}

/** Collisions are retried under a new name; the first claim almost always wins. */
const MAX_DESTINATION_ATTEMPTS = 5;
/** FAT-family volumes, and Linux `protected_hardlinks`, refuse the link. */
const LINK_UNSUPPORTED = ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'];

/**
 * Claims a fresh quarantine name with `claim`, which fails EEXIST rather than
 * replace whatever holds it, so no earlier quarantined record is overwritten.
 */
async function claimDestination(
  move: EntryMove,
  claim: (destination: string) => Promise<void>,
): Promise<string> {
  if (move.recordFolder !== undefined) {
    await claim(join(move.quarantine, move.name));
    return move.name;
  }
  for (let attempt = 1; ; attempt += 1) {
    const destinationName = `${move.destinationPrefix ?? ''}${quarantinedName(move.name)}`;
    try {
      await claim(join(move.quarantine, destinationName));
      return destinationName;
    } catch (error) {
      if (!hasCode(error, 'EEXIST') || attempt >= MAX_DESTINATION_ATTEMPTS)
        throw error;
    }
  }
}

async function isSameEntry(first: string, second: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    lstat(first).catch(() => null),
    lstat(second).catch(() => null),
  ]);
  return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
}

/**
 * Drops the quarantine name of a file whose journal name still links to it.
 * Removes a name only, never bytes; anything else at either name is kept.
 * Residual: by path, so a same-user swap after the check loses its name.
 */
async function dropExtraLink(
  move: EntryMove,
  destination: string,
): Promise<void> {
  if (await isSameEntry(move.source, destination))
    await unlink(destination).catch((error: unknown) => {
      move.host.warn?.('W5 lifecycle journal quarantine left a second link', {
        name: move.name,
        destination,
        error,
      });
    });
}

/**
 * A file is hard-linked into the quarantine, which never replaces a name, and
 * stays in the journal folder until that link holds the confirmed entry and
 * is synced. Only then is its journal name moved aside, never unlinked.
 */
async function linkFileEntry(move: EntryMove, stat: Stats): Promise<string> {
  const { name, identity, source, quarantine } = move;
  if ((await lifecycleJournalEntryStatIdentity(source)) !== identity)
    throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
  let destinationName: string;
  try {
    destinationName = await claimDestination(move, (destination) =>
      link(source, destination),
    );
  } catch (error) {
    // A filesystem without hard links for this file still allows the rename.
    if (!LINK_UNSUPPORTED.some((code) => hasCode(error, code))) throw error;
    return renameEntry(move, stat);
  }
  const destination = join(quarantine, destinationName);
  try {
    if ((await lifecycleJournalEntryStatIdentity(destination)) !== identity) {
      // Replaced before the link: the replacement keeps its journal name.
      await dropExtraLink(move, destination);
      throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
    }
    await move.host.flushDirectory(quarantine);
    // Changed after the link: whatever holds the journal name stays there.
    // A replaced entry keeps only its quarantine name; nothing is unlinked.
    if ((await lifecycleJournalEntryStatIdentity(source)) !== identity) {
      await dropExtraLink(move, destination);
      move.host.warn?.('W5 lifecycle journal entry changed during quarantine', {
        name,
        destination,
      });
      throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
    }
  } catch (error) {
    if (!(error instanceof LifecycleJournalQuarantineRefusedError))
      await dropExtraLink(move, destination);
    throw error;
  }
  await moveJournalNameAside(move, destination);
  return destinationName;
}

/**
 * Removes a linked file's journal name by renaming it to a fresh quarantine
 * name, so an entry that replaced it after the last check is moved, not
 * deleted, and goes back (`unconfirmed` when that put-back isn't confirmed).
 * Only then is the spare name of the confirmed entry unlinked. Residual (by
 * path; Node has no unlinkat or renameat2 NOREPLACE): a same-user process that
 * fills or swaps that fresh, random name loses it.
 */
async function moveJournalNameAside(
  move: EntryMove,
  destination: string,
): Promise<void> {
  const spare = join(move.quarantine, quarantinedName(move.name));
  try {
    await move.host.rename(move.source, spare, {
      beforeRetry: async () => {
        if (
          !(await matchesReviewedEntry(move.source, move)) ||
          !(await isSameEntry(move.source, destination)) ||
          (await entryStats(spare))
        )
          throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
      },
    });
  } catch (error) {
    await dropExtraLink(move, destination);
    throw error;
  }
  move.progress.renamed = true;
  if (await isSameEntry(spare, destination)) {
    await unlink(spare).catch((error: unknown) => {
      move.host.warn?.('W5 lifecycle journal quarantine left a second link', {
        name: move.name,
        destination: spare,
        error,
      });
    });
    return;
  }
  // Replaced after the last check: the confirmed entry keeps its quarantine
  // name, and the replacement returns to the journal.
  const restored = await putBackSpare(move, spare);
  move.host.warn?.('W5 lifecycle journal entry changed during quarantine', {
    name: move.name,
    destination,
    restored,
  });
  if (!restored) throw putBackUnconfirmed();
  // The identity check can fail on the confirmed entry itself; once it is
  // back in the journal, its quarantine link is a second name, not a move.
  await dropExtraLink(move, destination);
  move.progress.renamed = false;
  throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
}

async function restoreIfVacant(move: EntryMove, from: string): Promise<void> {
  await move.host.rename(from, move.source, {
    beforeRetry: async () => {
      if (await entryStats(move.source)) throw putBackUnconfirmed();
    },
  });
}

/**
 * A file goes back by hard link, which never replaces a newer journal entry;
 * anything else by rename only while the slot is free. What can't go back
 * stays in the quarantine, never deleted. True only when the replacement holds
 * its journal name again and both folders are synced.
 */
async function putBackSpare(move: EntryMove, spare: string): Promise<boolean> {
  let restored = false;
  try {
    const stat = await lstat(spare);
    if (stat.isFile()) {
      await link(spare, move.source);
      restored = await isSameEntry(move.source, spare);
      if (restored)
        await unlink(spare).catch((error: unknown) => {
          move.host.warn?.(
            'W5 lifecycle journal quarantine left a second link',
            { name: move.name, destination: spare, error },
          );
        });
    } else if (
      (await lifecycleJournalEntryStatIdentity(move.source)) === null
    ) {
      // Residual: by path, as in renameEntry's put-back.
      await restoreIfVacant(move, spare);
      restored = true;
    }
  } catch (error) {
    move.host.warn?.('W5 lifecycle journal replacement left in quarantine', {
      name: move.name,
      spareName: basename(spare),
      error,
    });
  }
  return syncAfterPutBack(move, restored);
}

/** Syncs both folders after a put-back; any failure leaves it unconfirmed. */
async function syncAfterPutBack(
  move: EntryMove,
  restored: boolean,
): Promise<boolean> {
  let synced = true;
  for (const directory of [move.directory, move.quarantine]) {
    try {
      await move.host.flushDirectory(directory);
    } catch (error) {
      synced = false;
      move.host.warn?.('W5 lifecycle journal put-back sync failed', {
        name: move.name,
        directory,
        error,
      });
    }
  }
  return restored && synced;
}

/**
 * A directory, a link, or a file without hard-link support moves by rename
 * into an exclusively created empty placeholder (a folder for a directory), so
 * the rename replaces only that placeholder. Windows never renames a directory
 * over an existing name, so a directory there takes no placeholder.
 */
async function renameEntry(move: EntryMove, stat: Stats): Promise<string> {
  const { name, source, quarantine, progress } = move;
  const isDirectory = stat.isDirectory();
  const placeholder = !isDirectory || !move.host.windows;
  const destinationName = await claimDestination(move, async (destination) => {
    if (!placeholder) return;
    try {
      if (isDirectory) await mkdir(destination, { mode: 0o700 });
      else await writeFile(destination, '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // EEXIST belongs to someone else. Any other failed creation may have
      // left a reservation, but without its identity we cannot remove it.
      if (
        !hasCode(error, 'EEXIST') &&
        !(await dropPlaceholder(move.host, destination, null))
      )
        throw reservationUnconfirmed(reportedName(move, basename(destination)));
      throw error;
    }
  });
  const destination = join(quarantine, destinationName);
  let claimed: Stats | null = null;
  try {
    claimed = placeholder ? await lstat(destination) : null;
    // The narrowest window: re-check right before the atomic rename.
    if (!(await matchesReviewedEntry(source, move)))
      throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
    // Residual (by-path, no renameat2 NOREPLACE): another same-user process
    // can still replace the source, caught below, or put a file at a file
    // placeholder's name, which this rename replaces.
    await move.host.rename(source, destination, {
      beforeRetry: async () => {
        const slot = await entryStats(destination);
        if (
          (claimed
            ? !slot ||
              slot.dev !== claimed.dev ||
              slot.ino !== claimed.ino ||
              (slot.isFile() && slot.size !== 0)
            : slot) ||
          !(await matchesReviewedEntry(source, move))
        )
          throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
      },
    });
  } catch (error) {
    if (
      placeholder &&
      !(await dropPlaceholder(move.host, destination, claimed))
    )
      throw reservationUnconfirmed(reportedName(move, destinationName));
    // Moving a directory to another folder rewrites its `..` entry, which
    // needs write permission on it. Retrying can't help; changing it would.
    if (
      isDirectory &&
      (stat.mode & 0o200) === 0 &&
      (hasCode(error, 'EACCES') || hasCode(error, 'EPERM'))
    ) {
      move.host.warn?.('W5 lifecycle journal quarantine failed', {
        name,
        renamed: false,
        error,
      });
      throw new LifecycleJournalQuarantineRefusedError(
        'failed',
        "Couldn't move this folder because its permissions don't allow it. It's still where it was. Move it manually.",
      );
    }
    throw error;
  }
  progress.renamed = true;
  progress.moved = {
    originalName: name,
    quarantinedName: reportedName(move, destinationName),
  };
  if (!(await matchesReviewedEntry(destination, move))) {
    // Replaced inside the window: put back what was moved if its slot is
    // free. Residual: an external writer filling the slot after this check is
    // replaced; this process's saves wait for the move.
    let restored = false;
    try {
      if ((await lifecycleJournalEntryStatIdentity(source)) === null) {
        await restoreIfVacant(move, destination);
        restored = true;
      }
    } catch (error) {
      move.host.warn?.('W5 lifecycle journal replacement left in quarantine', {
        name,
        spareName: basename(destination),
        error,
      });
    }
    restored = await syncAfterPutBack(move, restored);
    move.host.warn?.('W5 lifecycle journal entry changed during quarantine', {
      name,
      destination,
      restored,
    });
    if (!restored) throw putBackUnconfirmed();
    progress.renamed = false;
    throw new LifecycleJournalQuarantineRefusedError('changed', CHANGED);
  }
  return destinationName;
}

async function matchesReviewedEntry(
  path: string,
  move: EntryMove,
): Promise<boolean> {
  try {
    return (
      (await lifecycleJournalEntryStatIdentity(path)) === move.identity &&
      (!move.contents ||
        (await matchesReviewedBytes(move.host, path, move.contents)))
    );
  } catch (error) {
    move.host.warn?.('W5 lifecycle journal identity verification failed', {
      path,
      error,
    });
    return false;
  }
}

function reservationUnconfirmed(
  reservationName: string,
): LifecycleJournalQuarantineRefusedError {
  return new LifecycleJournalQuarantineRefusedError(
    'unconfirmed',
    'The move could not be confirmed. A quarantine reservation may remain and keep saved recovery material protected. Ask support before changing it.',
    reservationName,
  );
}

/**
 * Removes this move's own unused placeholder: an empty folder (`rmdir` fails
 * on any content) or an empty file still on the inode it was created on.
 * Residual: by path, as {@link dropExtraLink}.
 */
async function dropPlaceholder(
  host: JournalMoveHost,
  destination: string,
  claimed: Stats | null,
): Promise<boolean> {
  let removed = false;
  try {
    const stat = await lstat(destination);
    if (!claimed || stat.dev !== claimed.dev || stat.ino !== claimed.ino)
      return false;
    if (stat.isDirectory()) await rmdir(destination);
    else if (stat.isFile() && stat.size === 0) await unlink(destination);
    else return false;
    removed = true;
    await host.flushDirectory(dirname(destination));
    return true;
  } catch (error) {
    // A missing entry is clean; a failed directory flush is not confirmed.
    if (!removed && hasCode(error, 'ENOENT')) return true;
    host.warn?.(
      'W5 lifecycle journal quarantine placeholder cleanup unconfirmed',
      { destination, removed, error },
    );
    return false;
  }
}

/** Covers coarse timestamp ticks; only a path born just before protection waits. */
const BIRTH_ORDER_TIMEOUT_MS = 1_000;
const BIRTH_ORDER_RETRY_MS = 10;
/** Probes in the Canopy-owned `probeParent` and removes each probe. */
export async function isBornBeforeLaterDirectories(
  path: string,
  probeParent: string,
  readStats: (path: string) => Promise<Stats | null>,
  options?: {
    readonly dataRoot?: string;
    readonly signal?: AbortSignal;
    readonly expectedParent?: { readonly dev: number; readonly ino: number };
  },
): Promise<{ stat: Stats | null; verified: boolean }> {
  const signal = options?.signal;
  throwIfAborted(signal);
  let stat = await readStats(path);
  if (!stat || !(stat.birthtimeMs > 0)) return { stat, verified: false };
  const deadline = performance.now() + BIRTH_ORDER_TIMEOUT_MS;
  for (;;) {
    throwIfAborted(signal);
    let parentDir = probeParent;
    let verifiedParent: VerifiedDirectory | null = null;
    if (options?.dataRoot !== undefined) {
      try {
        verifiedParent = await verifyContainedDirectory(
          options.dataRoot,
          probeParent,
          options.expectedParent,
        );
      } catch {
        return { stat, verified: false };
      }
      if (!verifiedParent) return { stat, verified: false };
      parentDir = verifiedParent.path;
    }
    const probe = join(parentDir, `.w5-birth-order-${randomUUID()}`);
    let born: Stats;
    let created = false;
    try {
      await mkdir(probe);
      created = true;
      born = await lstat(probe);
      if (options?.dataRoot !== undefined && verifiedParent) {
        if (born.dev !== verifiedParent.dev) return { stat, verified: false };
        await resolveContainedRealPath(options.dataRoot, probe);
        const stillSame = await verifyContainedDirectory(
          options.dataRoot,
          probeParent,
          verifiedParent,
        );
        if (!stillSame) return { stat, verified: false };
      }
    } catch {
      return { stat, verified: false };
    } finally {
      if (created) {
        const safeToRemove =
          options?.dataRoot === undefined || !verifiedParent
            ? true
            : await verifyContainedDirectory(
                options.dataRoot,
                probeParent,
                verifiedParent,
              )
                .then((current) => current !== null)
                .catch(() => false);
        if (safeToRemove) {
          await rmdir(probe).catch((error: unknown) => {
            if (!hasCode(error, 'ENOENT')) throw error;
          });
        }
      }
    }
    throwIfAborted(signal);
    // Probe first: after a successful proof, directories born after this stat cannot match it.
    stat = await readStats(path);
    if (!stat || !(stat.birthtimeMs > 0) || born.dev !== stat.dev)
      return { stat, verified: false };
    if (born.birthtimeMs > stat.birthtimeMs) return { stat, verified: true };
    if (performance.now() >= deadline) return { stat, verified: false };
    // With valid same-device birth times, only a target born within a filesystem
    // tick of protection waits; an older target passes the first probe.
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError(signal));
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(abortError(signal));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, BIRTH_ORDER_RETRY_MS);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
/**
 * Whether the scanners would refuse on this recognized entry. Missing is
 * neither; symlinks, non-regular entries, multi-link files, and any read or
 * parse failure are unreadable. Files exceeding `maxReadBytes` return
 * `oversized` so callers fail closed without auto-quarantining valid legacy
 * records.
 */
async function lifecycleJournalEntryState(
  name: string,
  directory: string,
  options?: {
    readonly dataRoot?: string;
    readonly maxReadBytes?: number;
    readonly signal?: AbortSignal;
  },
): Promise<{
  readonly state: 'readable' | 'unreadable' | 'oversized' | 'missing';
  readonly bytesRead: number;
}> {
  const signal = options?.signal;
  throwIfAborted(signal);
  const maxBytes = options?.maxReadBytes ?? MAX_JOURNAL_READ_BYTES;
  const entryPath = join(directory, name);
  try {
    const stat = await lstat(entryPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
      return { state: 'unreadable', bytesRead: 0 };
    if (stat.size > maxBytes) return { state: 'oversized', bytesRead: 0 };
    return await withContainedFile(
      options?.dataRoot ?? directory,
      entryPath,
      async (handle) => {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.nlink !== 1)
          return { state: 'unreadable' as const, bytesRead: 0 };
        if (opened.size > maxBytes)
          return { state: 'oversized' as const, bytesRead: 0 };
        const content = await readBoundedHandleUtf8(handle, maxBytes, signal);
        if (content.status === 'oversized')
          return { state: 'oversized' as const, bytesRead: maxBytes };
        try {
          journalSchema.parse(JSON.parse(content.raw));
          return { state: 'readable' as const, bytesRead: content.bytesRead };
        } catch {
          return { state: 'unreadable' as const, bytesRead: content.bytesRead };
        }
      },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof ContainedPathRefusedError)
      return { state: 'unreadable', bytesRead: 0 };
    if (hasCode(error, 'ENOENT')) {
      // A dangling link at the name still refuses every scanner.
      const stat = await lstat(entryPath).catch(() => null);
      return { state: stat ? 'unreadable' : 'missing', bytesRead: 0 };
    }
    return { state: 'unreadable', bytesRead: 0 };
  }
}

/**
 * CAN-5024's birth-order identity for a journal entry of any kind, probed in
 * `probeParent` on the entry's device. `unverifiable:` when unproven.
 */
async function lifecycleJournalEntryIdentity(
  path: string,
  probeParent: string,
  options?: {
    readonly dataRoot?: string;
    readonly signal?: AbortSignal;
    readonly expectedParent?: { readonly dev: number; readonly ino: number };
  },
): Promise<{ identity: string; verified: boolean; stat: Stats } | null> {
  const { stat, verified } = await isBornBeforeLaterDirectories(
    path,
    probeParent,
    entryStats,
    options,
  );
  if (!stat) return null;
  return {
    identity: verified
      ? journalEntryIdentity(stat)
      : `${UNVERIFIABLE_IDENTITY}${journalEntryIdentity(stat)}`,
    verified,
    stat,
  };
}
/**
 * A file also adds its size and mtime, which a rename keeps, so an in-place
 * rewrite after review reads as changed. A directory's mtime changes with
 * its listing, so its physical identity stands alone.
 */
function journalEntryIdentity(stat: Stats): string {
  return stat.isFile()
    ? `${statIdentity(stat)}:${stat.size}:${stat.mtimeMs}`
    : statIdentity(stat);
}
/** Stat identity without the birth-order proof, for re-checks against a proven one. */
async function lifecycleJournalEntryStatIdentity(
  path: string,
): Promise<string | null> {
  const stat = await entryStats(path);
  return stat && journalEntryIdentity(stat);
}
async function entryStats(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
}

const UNVERIFIABLE_IDENTITY = 'unverifiable:';
