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

export const SHARED_RUN_COMMENTS_FILE_NAME = 'shared-run-comments.json';
const SHARED_RUN_COMMENTS_BACKUP_PATH = [
  'backups',
  'shared-run-comments',
  SHARED_RUN_COMMENTS_FILE_NAME,
] as const;

export interface SharedRunCommentEntry extends SharedRunCommentTarget {
  readonly externalId: string;
  readonly accountId?: string;
  readonly hiddenFrom?: readonly string[];
  readonly lastSeenCommentRevision: number;
  readonly lastPolledCommentRevision: number;
  readonly unreadCommentCount: number;
}

export interface ReplacedSharedRun extends SharedRunCommentTarget {
  readonly externalId: string;
  readonly accountId?: string;
}

interface RegistryState {
  readonly entries: readonly SharedRunCommentEntry[];
  readonly replaced: readonly ReplacedSharedRun[];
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
    worktreeId: worktreeIdForSavedReference(projectId, worktreeId),
    chatId,
    externalId,
    ...(typeof value.accountId === 'string' && value.accountId.length > 0
      ? { accountId: value.accountId }
      : {}),
    ...(Array.isArray(value.hiddenFrom)
      ? {
          hiddenFrom: value.hiddenFrom.filter(
            (account) => typeof account === 'string',
          ),
        }
      : {}),
    lastSeenCommentRevision: normalizeCount(value.lastSeenCommentRevision),
    lastPolledCommentRevision: normalizeCount(value.lastPolledCommentRevision),
    unreadCommentCount: normalizeCount(value.unreadCommentCount),
  };
}

function replacedRun(entry: SharedRunCommentEntry): ReplacedSharedRun {
  const { projectId, worktreeId, chatId, externalId, accountId } = entry;
  return {
    projectId,
    worktreeId,
    chatId,
    externalId,
    ...(accountId === undefined ? {} : { accountId }),
  };
}

export function isHiddenFrom(
  entry: SharedRunCommentEntry,
  account: string,
): boolean {
  return entry.hiddenFrom?.includes(account) === true;
}

function normalizeReplaced(value: unknown): ReplacedSharedRun[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    const entry = normalizeEntry(candidate);
    return entry ? [replacedRun(entry)] : [];
  });
}

function commentTimestamp(comment: { createdAt: string }): number {
  const parsed = Date.parse(comment.createdAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function countUnreadComments(
  detail: SharedRunCommentDetail,
  entry: SharedRunCommentEntry,
): { unreadCount: number; ownCommentsOnly: boolean } {
  const totalComments = detail.commentThreads.reduce(
    (sum, thread) => sum + thread.comments.length,
    0,
  );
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
  hasEntries(): Promise<boolean>;
  entries(): Promise<readonly SharedRunCommentEntry[]>;
  replaced(): Promise<readonly ReplacedSharedRun[]>;
  dropReplaced(externalId: string): Promise<void>;
  hide(entry: SharedRunCommentEntry, account: string): Promise<void>;
  find(target: SharedRunCommentTarget): Promise<SharedRunCommentEntry | null>;
  claimWindow(limit: number, account: string): Promise<SharedRunCommentEntry[]>;
  register(
    target: SharedRunCommentTarget & {
      readonly externalId: string;
      readonly accountId?: string;
    },
    options?: {
      readonly ifUnwatched?: boolean;
      readonly ifWatched?: boolean;
      readonly shownTo?: string;
    },
  ): Promise<void>;
  unregister(
    target: SharedRunCommentTarget,
    stillCurrent?: () => boolean,
    externalId?: string,
  ): Promise<boolean>;
  recordPolled(
    target: SharedRunCommentTarget,
    update: {
      readonly externalId: string;
      readonly commentRevision: number;
      readonly unreadCount: number;
    },
    stillCurrent?: () => boolean,
  ): Promise<SharedRunCommentEntry | null>;
  markSeen(
    publicationId: string,
    commentRevision: number,
    beforeWrite?: () => void,
    externalId?: string,
  ): Promise<SharedRunCommentEntry | null>;
}

export interface SharedRunCommentRegistryOptions {
  readonly dataRoot: string;
  readonly platform: string | null;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly onUnreadable?: (error: string) => void;
  readonly beforeReplace?: () => Promise<void>;
  readonly beforeBackupPublish?: () => Promise<void>;
}

class UpdateWithdrawnError extends Error {
  public constructor() {
    super('The update was withdrawn before it was written.');
    this.name = 'UpdateWithdrawnError';
  }
}

class RegistryChangedError extends Error {
  public constructor() {
    super('The registry changed since it was read.');
    this.name = 'RegistryChangedError';
  }
}

const MAX_UPDATE_ATTEMPTS = 3;

export function createSharedRunCommentRegistry(
  options: SharedRunCommentRegistryOptions,
): SharedRunCommentRegistry {
  const file = join(options.dataRoot, SHARED_RUN_COMMENTS_FILE_NAME);
  const rows = options.ownership ?? STORAGE_OWNERSHIP;

  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };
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
  let readText: string | null = null;
  const currentText = async (): Promise<string | null> => {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return null;
      throw error;
    }
  };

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
    const empty: RegistryState = { entries: [], replaced: [], pollCursor: 0 };
    if (text === null || text === undefined) return empty;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      options.onUnreadable?.(
        error instanceof Error ? error.message : String(error),
      );
      return empty;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) {
      options.onUnreadable?.('registry file has an unexpected shape');
      return empty;
    }
    const entries: SharedRunCommentEntry[] = [];
    for (const candidate of parsed.entries) {
      const entry = normalizeEntry(candidate);
      if (entry) entries.push(entry);
    }
    return {
      entries,
      replaced: normalizeReplaced(parsed.replaced),
      pollCursor: normalizeCount(parsed.pollCursor),
    };
  };

  const read = async (): Promise<RegistryState> => parse(await readRaw());

  const readForUpdate = async (): Promise<RegistryState> => {
    const text = await readRaw();
    readText = text ?? null;
    return parse(text);
  };

  let backedUp = false;
  const backUp = async (): Promise<void> => {
    if (backedUp) return;
    let bytes: Buffer;
    try {
      bytes = await readFile(file);
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error;
      return;
    }
    const copy = join(options.dataRoot, ...SHARED_RUN_COMMENTS_BACKUP_PATH);
    const staged = `${copy}.${randomUUID()}.tmp`;
    await mkdir(dirname(copy), { recursive: true });
    try {
      await writeFile(staged, bytes, { flag: 'wx', mode: 0o600 });
      await options.beforeBackupPublish?.();
      await link(staged, copy).catch((error: unknown) => {
        if (!isRecord(error) || error.code !== 'EEXIST') throw error;
      });
    } finally {
      await unlink(staged).catch(() => undefined);
    }
    backedUp = true;
  };

  const write = async (
    state: RegistryState,
    stillCurrent?: () => boolean,
  ): Promise<boolean> => {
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
      ...(state.replaced.length === 0 ? {} : { replaced: state.replaced }),
      pollCursor: state.pollCursor,
    };
    const text = `${JSON.stringify(body, null, 2)}\n`;
    try {
      await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 });
      await options.beforeReplace?.();
      await renameReplacing(temp, file, {
        platform: options.platform,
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

    entries: async () => (await read()).entries,

    replaced: async () => (await read()).replaced,

    dropReplaced: (externalId) =>
      serialUpdate(async () => {
        const state = await readForUpdate();
        const replaced = state.replaced.filter(
          (run) => run.externalId !== externalId,
        );
        if (replaced.length !== state.replaced.length)
          await write({ ...state, replaced });
      }),

    find: async (target) => {
      const state = await read();
      return state.entries[indexOf(state, target)] ?? null;
    },

    claimWindow: (limit, account) =>
      serialUpdate(async () => {
        const state = await readForUpdate();
        const visible = state.entries.filter(
          (entry) => !isHiddenFrom(entry, account),
        );
        const total = visible.length;
        if (total === 0 || limit <= 0) return [];
        if (total <= limit) {
          if (state.pollCursor !== 0) await write({ ...state, pollCursor: 0 });
          return visible;
        }
        const start = state.pollCursor % total;
        const window: SharedRunCommentEntry[] = [];
        for (let offset = 0; offset < limit; offset += 1) {
          const entry = visible[(start + offset) % total];
          if (entry) window.push(entry);
        }
        await write({ ...state, pollCursor: (start + limit) % total });
        return window;
      }),

    hide: (entry, account) =>
      serialUpdate(async () => {
        const state = await readForUpdate();
        const index = indexOf(state, entry);
        const existing = state.entries[index];
        if (existing?.externalId !== entry.externalId) return;
        const hiddenFrom = [
          ...new Set([...(existing.hiddenFrom ?? []), account]),
        ];
        await write({
          ...state,
          entries: state.entries.map((held, position) =>
            position === index ? { ...held, hiddenFrom } : held,
          ),
        });
      }),

    register: (target, registerOptions) =>
      serialUpdate(async () => {
        const state = await readForUpdate();
        const index = indexOf(state, target);
        const existing = state.entries[index];
        if (existing && registerOptions?.ifUnwatched) return;
        if (
          registerOptions?.ifWatched &&
          existing?.externalId !== target.externalId
        )
          return;
        if (existing && existing.externalId === target.externalId) {
          const accountId = target.accountId ?? existing.accountId;
          const shownTo = registerOptions?.shownTo ?? target.accountId;
          if (
            shownTo === undefined ||
            (existing.accountId === accountId &&
              !isHiddenFrom(existing, shownTo))
          )
            return;
          const { hiddenFrom = [], ...shown } = existing;
          const stillHidden = hiddenFrom.filter((held) => held !== shownTo);
          await write({
            ...state,
            entries: state.entries.map((entry, position) =>
              position === index
                ? {
                    ...shown,
                    ...(stillHidden.length === 0
                      ? {}
                      : { hiddenFrom: stillHidden }),
                    ...(accountId === undefined ? {} : { accountId }),
                  }
                : entry,
            ),
          });
          return;
        }
        const next: SharedRunCommentEntry = {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
          externalId: target.externalId,
          ...(target.accountId === undefined
            ? {}
            : { accountId: target.accountId }),
          lastSeenCommentRevision: 0,
          lastPolledCommentRevision: 0,
          unreadCommentCount: 0,
        };
        const replaced = state.replaced.filter(
          (run) => run.externalId !== target.externalId,
        );
        if (
          existing &&
          (existing.accountId === undefined ||
            existing.accountId !== target.accountId)
        )
          replaced.push(replacedRun(existing));
        await write({
          ...state,
          entries: [
            ...state.entries.filter((_, position) => position !== index),
            next,
          ],
          replaced,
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

    recordPolled: (target, update, stillCurrent) =>
      serialUpdate(async () => {
        const state = await readForUpdate();
        const index = indexOf(state, target);
        const existing = state.entries[index];
        if (existing?.externalId !== update.externalId) return null;
        const { lastSeenCommentRevision } = existing;
        const next: SharedRunCommentEntry = {
          ...existing,
          lastPolledCommentRevision: Math.max(
            existing.lastPolledCommentRevision,
            update.commentRevision,
          ),
          unreadCommentCount: Math.min(
            update.unreadCount,
            Math.max(0, update.commentRevision - lastSeenCommentRevision),
          ),
        };
        const entries = state.entries.map((entry, position) =>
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
