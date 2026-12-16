import type {
  CoreWorktreeRecoveryJournalWriteParams,
  CoreWorktreeRecoveryJournalWriteResult as WriteResult,
} from '@canopy/protocol/canopy-core';
import {
  quarantineJournalEntry,
  type JournalMoveHost,
} from './destructive-journal-move-aside';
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
  write(request: DestructiveJournalWrite): Promise<WriteResult>;
  recover(): Promise<DestructiveJournalRecovery>;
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
  // Moves wait for all earlier writes. Publish the barrier synchronously,
  // so even a write to an unrelated slot admitted later must wait for it.
  let barrier = Promise.resolve();
  const tails = new Map<string, Promise<unknown>>();
  // One change per entry at a time; different entries proceed together.
  const serial = <T>(
    name: string,
    exclusive: boolean,
    work: () => Promise<T>,
  ): Promise<T> => {
    const ready = exclusive
      ? Promise.all([barrier, ...tails.values()])
      : Promise.all([barrier, tails.get(name)]);
    const next = ready.then(work);
    const tail = next.catch(() => undefined);
    if (exclusive) barrier = tail.then(() => undefined);
    tails.set(name, tail);
    void tail.then(() => {
      if (tails.get(name) === tail) tails.delete(name);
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
          await rm(join(backups, name), { force: true }).catch(() => undefined);
        // A remove that stopped before dropping its backup left it alone; with
        // no journal directory at all, backups are kept as evidence.
        else if (
          present &&
          LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name) &&
          !live.has(name)
        )
          await serial(name, false, () => dropBackup(name)).catch(
            () => undefined,
          );
      for (const name of live) {
        if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name)) continue;
        await serial(name, false, async () => {
          const current = await readEntry(name).catch(() => undefined);
          if (current === null || (current && isJournal(current))) return;
          // Unsafe file types and read failures stay for the card too.
          const backup =
            current === undefined
              ? null
              : await readOrNull(join(backups, name)).catch(() => null);
          if (backup === null || !isJournal(backup)) {
            unrestored.push(name);
            return;
          }
          // One entry that cannot be restored never blocks the others.
          try {
            await place(join(directory, name), backup);
            await flush(directory);
            restored.push(name);
          } catch {
            unrestored.push(name);
          }
        });
      }
      return { restored, unrestored };
    },
  };
}
