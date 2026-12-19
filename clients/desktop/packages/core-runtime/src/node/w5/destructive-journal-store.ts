import {
  CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS,
  type CoreWorktreeRecoveryJournalReadEntryMatch,
  type CoreWorktreeRecoveryJournalReadResult as ReadResult,
  type CoreWorktreeRecoveryJournalWriteParams,
  type CoreWorktreeRecoveryJournalWriteResult as WriteResult,
} from '@canopy/protocol/canopy-core';
import {
  MAX_JOURNAL_READ_BYTES,
  quarantineJournalEntry,
  readBoundedHandleUtf8,
  scanUnreadableLifecycleJournalEntries,
  type JournalMoveHost,
} from './destructive-journal-move-aside';
import { lifecycleJournalSlotName } from './destructive-journal';
import { isWorkspaceId } from '../identifiers';
import { withContainedFile } from '../path-safety';
import {
  readWorkspaceIndex,
  readWorktreeList,
} from '../workspace/read-formats';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN,
  journalSchema,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';

/*
 * The destructive lifecycle journal's Tier-1 writer (CAN-9912 D3-3a,
 * CAN-10006). The directory, file names and schema version 1 stay as
 * Electron main wrote them, so every reader keeps reading the same bytes;
 * only the writer moves into core-daemon. The pattern is the daemon's other
 * Tier-1 stores: a synced temporary file renamed into place, then the
 * directory flushed (the host passes core-platform/directory-flush and
 * rename-with-retry, as w5-recovery.ts and w5/backup.ts use them). Each replace first keeps the slot's previous good bytes
 * in a sibling backup directory, and temporary files live there too, so the
 * journal directory never holds a name its scanners do not recognize.
 */

export const DESTRUCTIVE_JOURNAL_DIRECTORY = 'w5/destructive-lifecycles';
export const DESTRUCTIVE_JOURNAL_BACKUP_DIRECTORY =
  'w5/destructive-lifecycles-backup';
/** A journal is a few KiB; this bounds one request. */
export const DESTRUCTIVE_JOURNAL_MAX_BYTES = 1024 * 1024;
const TEMPORARY_NAME = /^\.tmp-[0-9a-f-]{36}$/;
/** Write ids remembered for a lost reply's retry. */
const REMEMBERED_WRITES = 512;

export type DestructiveJournalChange =
  CoreWorktreeRecoveryJournalWriteParams['change'];

export interface DestructiveJournalWrite {
  /** A journal entry name: a hashed slot or `<operationId>.json`. */
  readonly name: string;
  /** The SHA-256 of the bytes the writer last saw there; null for none. */
  readonly expected: string | null;
  /** The writer's key for this change; a retry reuses it. */
  readonly writeId: string;
  readonly change: DestructiveJournalChange;
}

export type DestructiveJournalRefusal = 'journal-conflict' | 'journal-invalid';

export class DestructiveJournalRefusedError extends Error {
  public constructor(
    public readonly code: DestructiveJournalRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'DestructiveJournalRefusedError';
  }
}

/** Test-only points a crash may stop the write at. */
export type DestructiveJournalCrashPoint =
  | 'backup-written'
  | 'temp-written'
  | 'renamed'
  | 'flushed';

export interface DestructiveJournalRecovery {
  /** Unreadable entries replaced with their verified backup. */
  readonly restored: readonly string[];
  /** Unreadable entries with no usable backup, left for the CAN-5335 card. */
  readonly unrestored: readonly string[];
}

export interface DestructiveJournalStore {
  inspect(signal?: AbortSignal): Promise<ReadResult>;
  write(request: DestructiveJournalWrite): Promise<WriteResult>;
  recover(): Promise<DestructiveJournalRecovery>;
}

const MAX_METADATA_FILE_BYTES = 4 * 1024 * 1024;
const MAX_METADATA_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_METADATA_WORKSPACES = 2_000;

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('The journal inspection was cancelled.');
  error.name = 'AbortError';
  return error;
}

async function readConfinedRegularUtf8(
  dataRoot: string,
  path: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ readonly raw: string; readonly bytesRead: number } | null> {
  if (signal?.aborted) throw abortError(signal);
  if (maxBytes <= 0) return null;
  try {
    return await withContainedFile(dataRoot, path, async (handle) => {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.size > maxBytes)
        return null;
      const content = await readBoundedHandleUtf8(handle, maxBytes, signal);
      return content.status === 'ok'
        ? { raw: content.raw, bytesRead: content.bytesRead }
        : null;
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

function fitProjectMatch(
  workspaceId: string,
  projectName: string,
): CoreWorktreeRecoveryJournalReadEntryMatch | null {
  if (
    workspaceId.length >
      CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.workspaceIdMaxLength ||
    projectName.length >
      CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.projectNameMaxLength
  ) {
    return null;
  }
  return {
    kind: 'project',
    workspaceId,
    projectName,
  };
}

function fitWorktreeMatch(
  workspaceId: string,
  worktreeId: string,
  projectName: string,
  worktreeName: string,
  worktreeCreatedAt: string | undefined,
): CoreWorktreeRecoveryJournalReadEntryMatch | null {
  if (
    workspaceId.length >
      CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.workspaceIdMaxLength ||
    worktreeId.length >
      CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.worktreeIdMaxLength ||
    projectName.length >
      CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.projectNameMaxLength ||
    worktreeName.length >
      CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.worktreeNameMaxLength ||
    (worktreeCreatedAt !== undefined &&
      worktreeCreatedAt.length >
        CORE_WORKTREE_RECOVERY_JOURNAL_MATCH_LIMITS.worktreeCreatedAtMaxLength)
  ) {
    return null;
  }
  return {
    kind: 'worktree',
    workspaceId,
    worktreeId,
    projectName,
    worktreeName,
    ...(worktreeCreatedAt !== undefined ? { worktreeCreatedAt } : {}),
  };
}

/**
 * Hashed slots of listed projects and worktrees under `<dataRoot>/workspaces`
 * restricted to `targetNames` (at most 100 entries). Best effort: an unreadable
 * or absent index only loses names, and match fields exceeding protocol bounds
 * are dropped while preserving the unreadable entry. Uses contained nonblocking
 * file opens with post-open identity checks and single-link enforcement; never writes.
 */
async function readListedJournalSlots(
  dataRoot: string,
  targetNames: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Map<string, CoreWorktreeRecoveryJournalReadEntryMatch>> {
  const slots = new Map<string, CoreWorktreeRecoveryJournalReadEntryMatch>();
  if (targetNames.size === 0) return slots;
  const workspacesDir = join(dataRoot, 'workspaces');
  let remainingBytes = MAX_METADATA_TOTAL_BYTES;
  const indexRead = await readConfinedRegularUtf8(
    dataRoot,
    join(workspacesDir, 'index.json'),
    Math.min(MAX_METADATA_FILE_BYTES, remainingBytes),
    signal,
  );
  if (indexRead === null) return slots;
  remainingBytes = Math.max(0, remainingBytes - indexRead.bytesRead);
  const index = readWorkspaceIndex(
    { state: 'present', raw: indexRead.raw },
    () => undefined,
  );
  if (index.authority === 'unreadable') return slots;
  let checkedWorkspaces = 0;
  for (const workspace of index.entries) {
    if (signal?.aborted) throw abortError(signal);
    if (slots.size >= targetNames.size) break;
    checkedWorkspaces += 1;
    if (checkedWorkspaces > MAX_METADATA_WORKSPACES) break;
    if (!isWorkspaceId(workspace.id)) continue;
    const projectSlot = lifecycleJournalSlotName(workspace.id);
    if (targetNames.has(projectSlot)) {
      const match = fitProjectMatch(workspace.id, workspace.name);
      if (match) slots.set(projectSlot, match);
    }
    if (slots.size >= targetNames.size) break;
    if (workspace.type === 'cowork' || remainingBytes <= 0) continue;
    const worktreesFileRead = await readConfinedRegularUtf8(
      dataRoot,
      join(workspacesDir, workspace.id, 'worktrees.json'),
      Math.min(MAX_METADATA_FILE_BYTES, remainingBytes),
      signal,
    );
    if (worktreesFileRead === null) continue;
    remainingBytes = Math.max(0, remainingBytes - worktreesFileRead.bytesRead);
    const worktreesRead = readWorktreeList(
      { state: 'present', raw: worktreesFileRead.raw },
      workspace.id,
    );
    if (worktreesRead.authority !== 'ok') continue;
    for (const worktree of worktreesRead.worktrees) {
      if (!worktree.uuid) continue;
      const wtSlot = lifecycleJournalSlotName(workspace.id, worktree.uuid);
      if (!targetNames.has(wtSlot)) continue;
      const worktreeName =
        typeof worktree.label === 'string'
          ? worktree.label
          : worktree.branchName;
      const createdAt =
        typeof worktree.createdAt === 'string' ? worktree.createdAt : undefined;
      const match = fitWorktreeMatch(
        workspace.id,
        worktree.uuid,
        workspace.name,
        worktreeName,
        createdAt,
      );
      if (match) slots.set(wtSlot, match);
      if (slots.size >= targetNames.size) break;
    }
  }
  return slots;
}

export function destructiveJournalDigest(
  bytes: string | Buffer | null,
): string | null {
  return bytes === null
    ? null
    : createHash('sha256').update(bytes).digest('hex');
}

function isJournal(bytes: Buffer | string): boolean {
  try {
    return journalSchema.safeParse(JSON.parse(bytes.toString())).success;
  } catch {
    return false;
  }
}

function missing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

async function readOrNull(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function durableWrite(
  path: string,
  bytes: Buffer | string,
): Promise<void> {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function createDestructiveJournalStore(
  options: JournalMoveHost & {
    readonly crashPoint?: (point: DestructiveJournalCrashPoint) => unknown;
  },
): DestructiveJournalStore {
  const flush = options.flushDirectory;
  const directory = join(options.dataRoot, DESTRUCTIVE_JOURNAL_DIRECTORY);
  const backups = join(options.dataRoot, DESTRUCTIVE_JOURNAL_BACKUP_DIRECTORY);
  const crash = async (point: DestructiveJournalCrashPoint): Promise<void> => {
    await options.crashPoint?.(point);
  };
  // Rare, explicitly drained moves stay retired for this daemon's lifetime,
  // even when unrelated writes evict the cached outcome.
  const retired = new Set<string>();
  const outcomes = new Map<string, { key: string; result: WriteResult }>();
  // Exclusive ops (moveAside, recover) wait for all earlier writes and active
  // reads and publish the barrier synchronously. Ordinary slot writes also
  // wait for previously admitted reads so no write can overtake an active scan.
  let barrier = Promise.resolve();
  let inspectTail = Promise.resolve();
  const tails = new Map<string, Promise<unknown>>();
  const reads = new Set<Promise<unknown>>();
  // One change per entry at a time; different entries proceed together when no
  // read or exclusive barrier lies between them.
  const serial = <T>(
    name: string,
    exclusive: boolean,
    work: () => Promise<T>,
  ): Promise<T> => {
    const ready = exclusive
      ? Promise.all([barrier, ...tails.values(), ...reads])
      : Promise.all([barrier, tails.get(name), ...reads]);
    const next = ready.then(work);
    const tail = next.catch(() => undefined);
    if (exclusive) barrier = tail.then(() => undefined);
    else {
      tails.set(name, tail);
      void tail.then(() => {
        if (tails.get(name) === tail) tails.delete(name);
      });
    }
    return next;
  };
  // Serialized inspection queue: at most one directory scan runs at a time
  // (preventing concurrent-caller scan amplification), waiting for any active
  // exclusive barrier and prior per-entry writes while blocking later writes
  // and exclusive moves. Aborting while queued exits immediately.
  const sharedRead = <T>(
    work: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const ready = Promise.all([barrier, inspectTail, ...tails.values()]);
    const waitReady = signal
      ? new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(abortError(signal));
            return;
          }
          const onAbort = (): void => reject(abortError(signal));
          signal.addEventListener('abort', onAbort, { once: true });
          void ready.then(() => {
            signal.removeEventListener('abort', onAbort);
            if (signal.aborted) reject(abortError(signal));
            else resolve();
          });
        })
      : ready.then(() => undefined);
    const next = waitReady.then(() => {
      if (signal?.aborted) throw abortError(signal);
      return work();
    });
    // The queue slot settles only after both this scan and every scan admitted
    // before it: a caller that aborts while queued gets its error at once, but
    // its slot still waits for the active scan, so a later scan never overlaps it.
    const tail = Promise.all([ready, next.catch(() => undefined)]).then(
      () => undefined,
    );
    reads.add(tail);
    inspectTail = tail;
    void tail.then(() => {
      reads.delete(tail);
    });
    return next;
  };
  const ensure = async (path: string): Promise<void> => {
    const created = await mkdir(path, { recursive: true, mode: 0o700 });
    // Flushed every time it is prepared: an earlier attempt may have created
    // the directories and then failed to flush them.
    const top = dirname(created ?? path);
    for (let current = path; ; current = dirname(current)) {
      await flush(current);
      if (current === top) break;
    }
  };
  // One creation for every entry: no write is acknowledged before both
  // directories and their parents are durable.
  let prepared: Promise<void> | undefined;
  const prepare = (): Promise<void> =>
    (prepared ??= (async () => {
      await ensure(directory);
      await ensure(backups);
    })().catch((error: unknown) => {
      prepared = undefined;
      throw error;
    }));
  /** Places synced bytes at `target` by rename from the backup directory. */
  const place = async (
    target: string,
    bytes: Buffer | string,
  ): Promise<void> => {
    const temporary = join(backups, `.tmp-${randomUUID()}`);
    try {
      await durableWrite(temporary, bytes);
      await crash('temp-written');
      await options.rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  };
  const dropBackup = async (name: string): Promise<void> => {
    try {
      await rm(join(backups, name));
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    await flush(backups);
  };
  const readEntry = async (name: string): Promise<Buffer | null> => {
    const path = join(directory, name);
    try {
      const stat = await lstat(path);
      // A link or second name belongs to a quarantine move; never write over it.
      if (!stat.isFile() || stat.nlink !== 1)
        throw new DestructiveJournalRefusedError(
          'journal-conflict',
          'The journal entry is not a single regular file.',
        );
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    return readOrNull(path);
  };
  const remember = (
    writeId: string,
    key: string,
    result: WriteResult,
  ): WriteResult => {
    outcomes.set(writeId, { key, result });
    const oldest = outcomes.keys().next();
    if (outcomes.size > REMEMBERED_WRITES && !oldest.done)
      outcomes.delete(oldest.value);
    return result;
  };

  return {
    async inspect(signal?: AbortSignal): Promise<ReadResult> {
      if (signal?.aborted) throw abortError(signal);
      const scan = await sharedRead(
        () =>
          scanUnreadableLifecycleJournalEntries(directory, {
            dataRoot: options.dataRoot,
            signal,
            maxReadBytes: options.maxReadBytes,
          }),
        signal,
      );
      if (scan.status === 'directory-unreadable') {
        options.warn?.('W5 destructive lifecycle journal cannot be listed', {
          code:
            scan.error instanceof Error && 'code' in scan.error
              ? scan.error.code
              : undefined,
          error: scan.error,
        });
        return { status: 'directory-unreadable' };
      }
      if (!scan.entries.length) return { status: 'clear' };
      // Outside the journal access: names come from the workspace index alone,
      // restricted to the <= 100 unreadable slots actually found.
      const targetNames = new Set(scan.entries.map((entry) => entry.name));
      const slots = await readListedJournalSlots(
        options.dataRoot,
        targetNames,
        signal,
      );
      return {
        status: 'unreadable-entries',
        entries: scan.entries.map((entry) => {
          const match = slots.get(entry.name);
          return match ? { ...entry, match } : entry;
        }),
      };
    },

    async write(request) {
      const { name, change } = request;
      if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name))
        throw new DestructiveJournalRefusedError(
          'journal-invalid',
          'Unrecognized journal entry name.',
        );
      if (
        change.kind === 'put' &&
        (Buffer.byteLength(change.bytes) > DESTRUCTIVE_JOURNAL_MAX_BYTES ||
          !isJournal(change.bytes))
      )
        throw new DestructiveJournalRefusedError(
          'journal-invalid',
          'The journal record is not a valid version 1 record.',
        );
      return serial(name, change.kind === 'moveAside', async () => {
        const target =
          change.kind === 'put' ? destructiveJournalDigest(change.bytes) : null;
        const key = JSON.stringify([
          name,
          change.kind,
          request.expected,
          change.kind === 'moveAside' ? change.identity : target,
        ]);
        if (change.kind === 'moveAside' && change.settleOnly)
          retired.add(request.writeId);
        const remembered = outcomes.get(request.writeId);
        if (remembered) {
          if (remembered.key !== key)
            throw new DestructiveJournalRefusedError(
              'journal-conflict',
              'The write id was used for another change.',
            );
          return remembered.result;
        }
        if (change.kind === 'moveAside') {
          if (request.expected !== null)
            throw new DestructiveJournalRefusedError(
              'journal-invalid',
              'Quarantine requires a reviewed identity.',
            );
          // A lost owner connection can outlive the caller's timeout. Wait
          // behind the original move, or retire its id if it never arrived.
          const unconfirmed: WriteResult = {
            digest: null,
            refusal: {
              reason: 'unconfirmed',
              message: 'Review the record again before you continue.',
            },
          };
          const result = retired.has(request.writeId)
            ? unconfirmed
            : await quarantineJournalEntry(options, name, change.identity);
          if (result.quarantinedName) {
            try {
              await dropBackup(name);
            } catch {
              return remember(request.writeId, key, unconfirmed);
            }
          }
          return remember(request.writeId, key, result);
        }
        await prepare();
        const current = await readEntry(name);
        const digest = destructiveJournalDigest(current);
        // Already applied: a retry whose reply was lost, even across restarts.
        // The first attempt may have stopped before its flush, so finish it.
        if (digest === target) {
          // The live change is durable before its backup goes.
          await flush(directory);
          if (change.kind === 'remove') await dropBackup(name);
          return remember(request.writeId, key, { digest: target });
        }
        if (digest !== request.expected)
          throw new DestructiveJournalRefusedError(
            'journal-conflict',
            'The journal entry changed since the writer read it.',
          );
        // The backup always follows the live entry's own lineage.
        if (current === null) await dropBackup(name);
        else if (isJournal(current)) {
          await place(join(backups, name), current);
          await flush(backups);
        }
        await crash('backup-written');
        if (change.kind === 'put')
          await place(join(directory, name), change.bytes);
        else await rm(join(directory, name), { force: true });
        await crash('renamed');
        await flush(directory);
        await crash('flushed');
        if (change.kind === 'remove') await dropBackup(name);
        return remember(request.writeId, key, { digest: target });
      });
    },

    async recover() {
      // Run recovery under the exclusive barrier without re-entering `serial`,
      // so first-write recovery waits for any admitted inspection and blocks
      // later reads/writes until restoration settles.
      return serial('*', true, async () => {
        const restored: string[] = [];
        const unrestored: string[] = [];
        const list = async (path: string): Promise<string[]> =>
          (
            await readdir(path).catch((error: unknown) => {
              if (missing(error)) return [];
              throw error;
            })
          ).sort();
        const present = await lstat(directory).then(
          () => true,
          (error: unknown) => {
            if (missing(error)) return false;
            throw error;
          },
        );
        const live = new Set(await list(directory));
        // A remove's unlink is durable before its orphaned backup goes.
        if (present) await flush(directory);
        for (const name of await list(backups))
          if (TEMPORARY_NAME.test(name))
            await rm(join(backups, name), { force: true }).catch(
              () => undefined,
            );
          // A remove that stopped before dropping its backup left it alone; with
          // no journal directory at all, backups are kept as evidence.
          else if (
            present &&
            LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name) &&
            !live.has(name)
          )
            await dropBackup(name).catch(() => undefined);
        const recoveryMaxBytes = options.maxReadBytes ?? MAX_JOURNAL_READ_BYTES;
        const readBoundedRecoveryFile = async (
          filePath: string,
        ): Promise<
          | { readonly status: 'ok'; readonly raw: string }
          | { readonly status: 'missing' }
          | { readonly status: 'oversized' }
          | { readonly status: 'unreadable' }
        > => {
          try {
            const stat = await lstat(filePath);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
              return { status: 'unreadable' };
            if (stat.size > recoveryMaxBytes) return { status: 'oversized' };
            return await withContainedFile(
              options.dataRoot,
              filePath,
              async (handle) => {
                const opened = await handle.stat();
                if (!opened.isFile() || opened.nlink !== 1)
                  return { status: 'unreadable' as const };
                if (opened.size > recoveryMaxBytes)
                  return { status: 'oversized' as const };
                const content = await readBoundedHandleUtf8(
                  handle,
                  recoveryMaxBytes,
                );
                return content.status === 'ok'
                  ? { status: 'ok' as const, raw: content.raw }
                  : { status: 'oversized' as const };
              },
            );
          } catch (error) {
            if (missing(error)) return { status: 'missing' };
            return { status: 'unreadable' };
          }
        };
        for (const name of live) {
          if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name)) continue;
          const liveRead = await readBoundedRecoveryFile(join(directory, name));
          if (liveRead.status === 'missing') continue;
          if (liveRead.status === 'ok' && isJournal(liveRead.raw)) continue;
          // Non-regular/multi-link/oversized live entries stay untouched for
          // manual review rather than being overwritten by a backup.
          if (liveRead.status !== 'ok') {
            unrestored.push(name);
            continue;
          }
          const backupRead = await readBoundedRecoveryFile(join(backups, name));
          if (backupRead.status !== 'ok' || !isJournal(backupRead.raw)) {
            unrestored.push(name);
            continue;
          }
          // One entry that cannot be restored never blocks the others.
          try {
            await place(join(directory, name), backupRead.raw);
            await flush(directory);
            restored.push(name);
          } catch {
            unrestored.push(name);
          }
        }
        return { restored, unrestored };
      });
    },
  };
}
