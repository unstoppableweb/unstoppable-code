import { randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SharedRunCommentDetail } from '@canopy/protocol/canopy-core';
import { assertStorageWriteAllowed, STORAGE_OWNERSHIP } from '../../storage';
import type { StorageOwnershipRow } from '../../storage';
import { renameReplacing } from '../rename-replacing';
import { worktreeIdForSavedReference } from '../w5/worktree-storage-keys';
import {
  normalizeCount,
  sharedRunCommentKey,
  sharedRunIdempotencyKey,
  type SharedRunCommentTarget,
} from './run-comment-keys';

/*
 * The device's registry of shared runs whose comments are polled
 * (`shared_run_comments`, CAN-397), owned by core-daemon as its single writer
 * (CAN-10301 A2). It bounds the poll to the runs shared here, keyed by chat
 * with the hosted run id saved at share time, and keeps each run's seen and
 * polled comment revisions so an unread badge survives a restart. Comment
 * bodies are never stored: comments stay hosted. The file format is Electron
 * main's, unchanged, so the move needs no migration.
 */

export const SHARED_RUN_COMMENTS_FILE_NAME = 'shared-run-comments.json';
/**
 * The registry as Electron main left it, kept once before the daemon's first
 * write (the Phase 0B backup, CAN-10301 A2), relative to the data root.
 */
const SHARED_RUN_COMMENTS_BACKUP_PATH = [
  'backups',
  'shared-run-comments',
  SHARED_RUN_COMMENTS_FILE_NAME,
] as const;

/** One watched shared run, keyed by its chat. */
export interface SharedRunCommentEntry extends SharedRunCommentTarget {
  /** `SharedRun.externalId` as of the last successful share. */
  readonly externalId: string;
  /** Highest `commentRevision` the user has seen for this run. */
  readonly lastSeenCommentRevision: number;
  /** Highest `commentRevision` observed from the server. */
  readonly lastPolledCommentRevision: number;
  /** Comments added since `lastSeenCommentRevision`, for the unread badge. */
  readonly unreadCommentCount: number;
}

interface RegistryState {
  readonly entries: readonly SharedRunCommentEntry[];
  /** The poll window's rotating start, so no entry starves. */
  readonly pollCursor: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function normalizeEntry(value: unknown): SharedRunCommentEntry | null {
  if (!isRecord(value)) return null;
  const { projectId, worktreeId, chatId, externalId } = value;
  if (
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof chatId !== 'string' ||
    typeof externalId !== 'string' ||
    externalId.length === 0
  )
    return null;
  return {
    projectId,
    // An entry saved under the worktree's older id is the current worktree's.
    worktreeId: worktreeIdForSavedReference(projectId, worktreeId),
    chatId,
    externalId,
    lastSeenCommentRevision: normalizeCount(value.lastSeenCommentRevision),
    lastPolledCommentRevision: normalizeCount(value.lastPolledCommentRevision),
    unreadCommentCount: normalizeCount(value.unreadCommentCount),
  };
}

/** A comment's sortable time; an unparseable one sorts oldest. */
function commentTimestamp(comment: { createdAt: string }): number {
  const parsed = Date.parse(comment.createdAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Comments newer than the seen revision. The revision moves once per change
 * (create, reply, resolve), so its delta is an upper bound, clamped to the
 * run's comment total. `ownCommentsOnly` is true when every new comment is
 * the viewer's own, read newest first across threads.
 */
export function countUnreadComments(
  detail: SharedRunCommentDetail,
  entry: SharedRunCommentEntry,
): { unreadCount: number; ownCommentsOnly: boolean } {
  const totalComments = detail.commentThreads.reduce(
    (sum, thread) => sum + thread.comments.length,
    0,
  );
  // First poll of an already-commented run: everything is unread.
  const previouslyCounted =
    entry.lastSeenCommentRevision === 0 ? 0 : entry.unreadCommentCount;
  const revisionDelta = Math.max(
    0,
    detail.commentRevision - entry.lastSeenCommentRevision,
  );
  const unreadCount = Math.min(
    totalComments,
    Math.max(previouslyCounted, revisionDelta),
  );
  // Threads arrive in thread order, so sort by comment time before taking the
  // newest; only the revisions above the seen marker count.
  const authorWindow = Math.min(unreadCount, revisionDelta);
  const newestComments =
    authorWindow === 0
      ? []
      : detail.commentThreads
          .flatMap((thread) => thread.comments)
          .sort((a, b) => commentTimestamp(a) - commentTimestamp(b))
          .slice(-authorWindow);
  const ownCommentsOnly =
    unreadCount > 0 &&
    detail.viewerUserId !== null &&
    newestComments.length > 0 &&
    newestComments.every(
      (comment) => comment.author.userId === detail.viewerUserId,
    );
  return { unreadCount, ownCommentsOnly };
}

export interface SharedRunCommentRegistry {
  /** Whether anything is watched, without a write. */
  hasEntries(): Promise<boolean>;
  find(target: SharedRunCommentTarget): Promise<SharedRunCommentEntry | null>;
  /** This tick's window, advancing the persisted rotating cursor. */
  claimWindow(limit: number): Promise<SharedRunCommentEntry[]>;
  /**
   * Watch a run; the same run keeps its state, a new one starts clean. With
   * `ifUnwatched`, a chat that already watches a run keeps it.
   */
  register(
    target: SharedRunCommentTarget & { readonly externalId: string },
    options?: { readonly ifUnwatched?: boolean },
  ): Promise<void>;
  /**
   * Stop watching; false when the chat was not watched, when `externalId`
   * is given and the row names another run (checked in the same serialized
   * update as the write), or when `stillCurrent` fails just before the write.
   */
  unregister(
    target: SharedRunCommentTarget,
    stillCurrent?: () => boolean,
    externalId?: string,
  ): Promise<boolean>;
  /**
   * Record a poll, reconciled against the row as it is now. With
   * `stillCurrent`, nothing is written, and null answered, unless it holds
   * just before the file is replaced.
   */
  recordPolled(
    target: SharedRunCommentTarget,
    update: {
      readonly externalId: string;
      readonly commentRevision: number;
      readonly unreadCount: number;
    },
    stillCurrent?: () => boolean,
  ): Promise<SharedRunCommentEntry | null>;
  /**
   * Mark comments seen through `commentRevision`, never backwards. Null when
   * no watched run has that publication id. `beforeWrite` runs in the queue
   * before the read, so a caller that stopped waiting can write nothing.
   * With `externalId`, a row now watching another run is answered as it is,
   * unwritten.
   */
  markSeen(
    publicationId: string,
    commentRevision: number,
    beforeWrite?: () => void,
    externalId?: string,
  ): Promise<SharedRunCommentEntry | null>;
}

export interface SharedRunCommentRegistryOptions {
  readonly dataRoot: string;
  /** The host operating system, for Windows rename retries. */
  readonly platform: string | null;
  /** The compiled rows by default; writes refuse unless they name the daemon. */
  readonly ownership?: readonly StorageOwnershipRow[];
  /** A file that exists but cannot be read: every badge goes quiet. */
  readonly onUnreadable?: (error: string) => void;
  /**
   * Runs after the new text is staged and before the file is compared and
   * replaced: a seam for proving the compare against an outside writer.
   */
  readonly beforeReplace?: () => Promise<void>;
  /**
   * Runs after the backup's bytes are staged and before they are published:
   * a seam for proving an interrupted backup is never taken as one.
   */
  readonly beforeBackupPublish?: () => Promise<void>;
}

/** The update's caller no longer holds: nothing is written. */
class UpdateWithdrawnError extends Error {
  public constructor() {
    super('The update was withdrawn before it was written.');
    this.name = 'UpdateWithdrawnError';
  }
}

/** The file changed since this process read it: re-read and try again. */
class RegistryChangedError extends Error {
  public constructor() {
    super('The registry changed since it was read.');
    this.name = 'RegistryChangedError';
  }
}

/** How often an update re-reads after an outside write before giving up. */
const MAX_UPDATE_ATTEMPTS = 3;

export function createSharedRunCommentRegistry(
  options: SharedRunCommentRegistryOptions,
): SharedRunCommentRegistry {
  const file = join(options.dataRoot, SHARED_RUN_COMMENTS_FILE_NAME);
  const rows = options.ownership ?? STORAGE_OWNERSHIP;

  // Every read-modify-write runs one at a time, so a poll and a markSeen
  // never clobber each other.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };
  // A careful co-writer (review 2): an older desktop may still write this
  // file beside the daemon. Each update re-runs from a fresh read when the
  // file changed since its read, so an outside write is never lost.
  const serialUpdate = <T>(run: () => Promise<T>): Promise<T> =>
    serial(async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await run();
        } catch (error) {
          if (
            !(error instanceof RegistryChangedError) ||
            attempt >= MAX_UPDATE_ATTEMPTS
          )
            throw error;
        }
      }
    });
  // The text the last read found (null: no file), which a write compares.
  let readText: string | null = null;
  const currentText = async (): Promise<string | null> => {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return null;
      throw error;
    }
  };

  // The file's text: null when there is none, undefined when it can't be read.
  const readRaw = async (): Promise<string | null | undefined> => {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return null;
      options.onUnreadable?.(
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    }
  };

  const parse = (text: string | null | undefined): RegistryState => {
    if (text === null || text === undefined)
      return { entries: [], pollCursor: 0 };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      options.onUnreadable?.(
        error instanceof Error ? error.message : String(error),
      );
      return { entries: [], pollCursor: 0 };
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) {
      options.onUnreadable?.('registry file has an unexpected shape');
      return { entries: [], pollCursor: 0 };
    }
    const entries: SharedRunCommentEntry[] = [];
    for (const candidate of parsed.entries) {
      const entry = normalizeEntry(candidate);
      if (entry) entries.push(entry);
    }
    return { entries, pollCursor: normalizeCount(parsed.pollCursor) };
  };

  const read = async (): Promise<RegistryState> => parse(await readRaw());

  // An update's own read: its text is what that update's write compares, so
  // a read outside the queue never stands in for it.
  const readForUpdate = async (): Promise<RegistryState> => {
    const text = await readRaw();
    readText = text ?? null;
    return parse(text);
  };

  // Before this process's first write, the file as it was is copied to
  // SHARED_RUN_COMMENTS_BACKUP_PATH, unless a copy is there: the copy is made
  // once and never replaced, as the tracked-plans backup (CAN-9910) is. The
  // bytes are staged in a temp file first and published with link(), which
  // never replaces a backup, so a copy cut short is never taken for one
  // (review 7).
  let backedUp = false;
  const backUp = async (): Promise<void> => {
    if (backedUp) return;
    let bytes: Buffer;
    try {
      bytes = await readFile(file);
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error;
      // Nothing to keep yet. The backup stays due: an older desktop may
      // create the file before this write's compare, and the retry backs
      // that file up. A write that lands from nothing settles it (review 11).
      return;
    }
    const copy = join(options.dataRoot, ...SHARED_RUN_COMMENTS_BACKUP_PATH);
    const staged = `${copy}.${randomUUID()}.tmp`;
    await mkdir(dirname(copy), { recursive: true });
    try {
      await writeFile(staged, bytes, { flag: 'wx', mode: 0o600 });
      await options.beforeBackupPublish?.();
      await link(staged, copy).catch((error: unknown) => {
        // A backup is already there: it was published whole, and stays.
        if (!isRecord(error) || error.code !== 'EEXIST') throw error;
      });
    } finally {
      await unlink(staged).catch(() => undefined);
    }
    backedUp = true;
  };

  // False when `stillCurrent` failed and nothing was written.
  const write = async (
    state: RegistryState,
    stillCurrent?: () => boolean,
  ): Promise<boolean> => {
    // The daemon is the row's single writer (CAN-10301 flip).
    assertStorageWriteAllowed('shared_run_comments', 'daemon', rows);
    try {
      if (!(await lstat(file)).isFile())
        throw new Error('Refusing to replace a registry that is not a file.');
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error;
    }
    await backUp();
    await mkdir(options.dataRoot, { recursive: true });
    const temp = join(
      options.dataRoot,
      `.${SHARED_RUN_COMMENTS_FILE_NAME}.${randomUUID()}.tmp`,
    );
    const body = {
      version: 1,
      entries: state.entries,
      pollCursor: state.pollCursor,
    };
    const text = `${JSON.stringify(body, null, 2)}\n`;
    try {
      await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 });
      await options.beforeReplace?.();
      await renameReplacing(temp, file, {
        platform: options.platform,
        // Before every attempt, Windows retries included (review 4): an
        // outside write since the read refuses this one, and the update
        // re-runs from a fresh read; a caller that no longer holds writes
        // nothing.
        rename: async (from, to) => {
          if ((await currentText()) !== readText)
            throw new RegistryChangedError();
          if (stillCurrent && !stillCurrent()) throw new UpdateWithdrawnError();
          await rename(from, to);
        },
      });
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      if (error instanceof UpdateWithdrawnError) return false;
      throw error;
    }
    readText = text;
    // Landed: the file was either backed up first or created here from
    // nothing, so there is nothing older left to keep (review 11).
    backedUp = true;
    return true;
  };

  const indexOf = (
    state: RegistryState,
    target: SharedRunCommentTarget,
  ): number => {
    const key = sharedRunCommentKey(target);
    return state.entries.findIndex(
      (entry) => sharedRunCommentKey(entry) === key,
    );
  };

  return {
    hasEntries: async () => (await read()).entries.length > 0,

    find: async (target) => {
      const state = await read();
      return state.entries[indexOf(state, target)] ?? null;
    },

    // A fixed window starved every entry past it (new shares append, quiet
    // runs never move), so the window rotates through a persisted cursor.
    claimWindow: (limit) =>
      serialUpdate(async () => {
        const state = await readForUpdate();
        const total = state.entries.length;
        if (total === 0 || limit <= 0) return [];
        if (total <= limit) {
          if (state.pollCursor !== 0) await write({ ...state, pollCursor: 0 });
          return [...state.entries];
        }
        const start = state.pollCursor % total;
        const window: SharedRunCommentEntry[] = [];
        for (let offset = 0; offset < limit; offset += 1) {
          const entry = state.entries[(start + offset) % total];
          if (entry) window.push(entry);
        }
        await write({ ...state, pollCursor: (start + limit) % total });
        return window;
      }),

    register: (target, registerOptions) =>
      serialUpdate(async () => {
        const state = await readForUpdate();
        const index = indexOf(state, target);
        const existing = state.entries[index];
        if (existing && existing.externalId === target.externalId) return;
        if (existing && registerOptions?.ifUnwatched) return;
        // A new hosted run starts clean: the old run's threads went with it.
        const next: SharedRunCommentEntry = {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
          externalId: target.externalId,
          lastSeenCommentRevision: 0,
          lastPolledCommentRevision: 0,
          unreadCommentCount: 0,
        };
        await write({
          ...state,
          entries: [
            ...state.entries.filter((_, position) => position !== index),
            next,
          ],
        });
      }),

    unregister: (target, stillCurrent, externalId) =>
      serialUpdate(async () => {
        const state = await readForUpdate();
        const index = indexOf(state, target);
        if (index === -1) return false;
        if (
          externalId !== undefined &&
          state.entries[index]?.externalId !== externalId
        )
          return false;
        return write(
          {
            ...state,
            entries: state.entries.filter((_, position) => position !== index),
          },
          stillCurrent,
        );
      }),

    // The caller counted from a snapshot taken before its fetch, so a
    // markSeen may have landed since: reconcile against the row now.
    recordPolled: (target, update, stillCurrent) =>
      serialUpdate(async () => {
        const state = await readForUpdate();
        const index = indexOf(state, target);
        const existing = state.entries[index];
        const lastSeenCommentRevision = existing?.lastSeenCommentRevision ?? 0;
        const next: SharedRunCommentEntry = {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
          externalId: update.externalId,
          lastSeenCommentRevision,
          lastPolledCommentRevision: Math.max(
            existing?.lastPolledCommentRevision ?? 0,
            update.commentRevision,
          ),
          unreadCommentCount: Math.min(
            update.unreadCount,
            Math.max(0, update.commentRevision - lastSeenCommentRevision),
          ),
        };
        // In place, so the poll window's rotation never depends on activity.
        const entries =
          index === -1
            ? [...state.entries, next]
            : state.entries.map((entry, position) =>
                position === index ? next : entry,
              );
        return (await write({ ...state, entries }, stillCurrent)) ? next : null;
      }),

    markSeen: (publicationId, commentRevision, beforeWrite, externalId) =>
      serialUpdate(async () => {
        beforeWrite?.();
        const state = await readForUpdate();
        const index = state.entries.findIndex(
          (entry) =>
            sharedRunIdempotencyKey(
              entry.projectId,
              entry.worktreeId,
              entry.chatId,
            ) === publicationId,
        );
        const existing = state.entries[index];
        if (!existing) return null;
        // A mark for the chat's old run, queued before it was shared again,
        // never moves the new run's marker (review 5).
        if (externalId !== undefined && existing.externalId !== externalId)
          return existing;
        const seen = Math.max(
          existing.lastSeenCommentRevision,
          normalizeCount(commentRevision),
        );
        const next: SharedRunCommentEntry = {
          ...existing,
          lastSeenCommentRevision: seen,
          lastPolledCommentRevision: Math.max(
            existing.lastPolledCommentRevision,
            seen,
          ),
          // Only a mark covering the latest poll clears the badge: a false
          // unread is safer than a hidden one.
          unreadCommentCount:
            seen >= existing.lastPolledCommentRevision
              ? 0
              : existing.unreadCommentCount,
        };
        await write({
          ...state,
          entries: state.entries.map((entry, position) =>
            position === index ? next : entry,
          ),
        });
        return next;
      }),
  };
}
