import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  LIVE_SHARE_COMMENT_ERROR_CODES,
  LIVE_SHARE_COMMENT_DELETED_IDS_KEPT,
  LIVE_SHARE_COMMENTS_PER_CHAT,
  LiveShareCommentsFileSchema,
  type LiveShareCommentsFile,
  type LiveShareStoredComment,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import {
  liveShareFileIo,
  type LiveShareHostGrantStoreIo,
} from './host-grant-store';

/**
 * Live share comments on the owner's computer (CAN-10119, P5): the
 * core-owned `live_share_comments` namespace, one JSON file per chat under
 * `<data>/live-share/comments/`, written only by this store and serialized
 * in process. Never transcript rows, so nothing that reads a transcript
 * (model history, summaries, seeds, forks, exports) can see them.
 *
 * A comment keeps the author's grant and account and the name recorded
 * when it was written, so it stays attributed after the author is removed
 * (D8). It is kept until its author or the owner deletes it; archiving a
 * chat keeps its file. A deleted comment's text is gone from disk; the
 * chat's last 5,000 deleted ids are remembered, so a retried create can't
 * bring one back (a retry arrives within seconds). An id older than that can
 * be written again, by its author or anyone, always under its real author's
 * name; an old quote marker naming it resolves the new text, still wrapped
 * as untrusted. A damaged or newer
 * file fails closed: nothing in that chat is read or overwritten.
 */

export const LIVE_SHARE_COMMENTS_DIRECTORY = join('live-share', 'comments');

/** Chats whose comments stay read in memory, and their bytes in total. */
const MAX_CACHED_CHATS = 64;
const MAX_CACHED_BYTES = 32 * 1024 * 1024;

type CommentsFile = LiveShareCommentsFile;
export type { LiveShareStoredComment };

export interface LiveShareCommentChatKey {
  readonly projectId: string;
  readonly entryId: string;
  readonly chatId: string;
}

export interface LiveShareCommentStore {
  list(
    key: LiveShareCommentChatKey,
  ): Promise<readonly LiveShareStoredComment[]>;
  get(
    key: LiveShareCommentChatKey,
    commentId: string,
  ): Promise<LiveShareStoredComment | null>;
  /**
   * Adds the comment, or returns the one already stored under its id by the
   * same author (`created: false`). Another author's id, or a deleted one,
   * is refused as not found.
   */
  create(
    key: LiveShareCommentChatKey,
    comment: LiveShareStoredComment,
  ): Promise<{ comment: LiveShareStoredComment; created: boolean }>;
  /**
   * Deletes the comment when `allowed` accepts it; returns what was
   * deleted, or null when there was nothing to delete.
   */
  delete(
    key: LiveShareCommentChatKey,
    commentId: string,
    allowed: (comment: LiveShareStoredComment) => void,
  ): Promise<LiveShareStoredComment | null>;
}

function storeUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: LIVE_SHARE_COMMENT_ERROR_CODES.storeUnavailable,
    message: "This chat's messages can't be read right now.",
    retry: { kind: 'same_request', delayMs: 5_000 },
  });
}

export function liveShareCommentNotFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: LIVE_SHARE_COMMENT_ERROR_CODES.notFound,
    message: 'That message is gone.',
    retry: { kind: 'never' },
  });
}

/** The chat's file name: a digest, so no id becomes a path. */
export function liveShareCommentsFileName(
  key: LiveShareCommentChatKey,
): string {
  return `${createHash('sha256')
    .update(`${key.projectId}\0${key.entryId}\0${key.chatId}`)
    .digest('hex')}.json`;
}

export function createLiveShareCommentStore(options: {
  readonly dataRoot: string;
  readonly io?: LiveShareHostGrantStoreIo;
}): LiveShareCommentStore {
  const directory = join(options.dataRoot, LIVE_SHARE_COMMENTS_DIRECTORY);
  const io = options.io ?? liveShareFileIo;
  // One chain per chat file: a large write in one chat never holds up
  // another chat's reads, writes or the owner's quote.
  const tails = new Map<string, Promise<unknown>>();
  const cache = new Map<string, { file: CommentsFile; bytes: number }>();
  let cachedBytes = 0;

  const serialized = <T>(
    key: LiveShareCommentChatKey,
    task: () => Promise<T>,
  ): Promise<T> => {
    const name = liveShareCommentsFileName(key);
    const previous = tails.get(name) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    tails.set(name, tail);
    void tail.then(() => {
      if (tails.get(name) === tail) tails.delete(name);
    });
    return run;
  };

  const forget = (name: string): void => {
    const entry = cache.get(name);
    if (!entry) return;
    cachedBytes -= entry.bytes;
    cache.delete(name);
  };

  const remember = (name: string, file: CommentsFile, bytes: number): void => {
    forget(name);
    cache.set(name, { file, bytes });
    cachedBytes += bytes;
    // Least recently used first, never the chat just read or written.
    for (const oldest of cache.keys()) {
      if (cache.size <= 1) break;
      if (cache.size <= MAX_CACHED_CHATS && cachedBytes <= MAX_CACHED_BYTES)
        break;
      forget(oldest);
    }
  };

  const load = async (key: LiveShareCommentChatKey): Promise<CommentsFile> => {
    const name = liveShareCommentsFileName(key);
    const cached = cache.get(name);
    if (cached) {
      cache.delete(name);
      cache.set(name, cached);
      return cached.file;
    }
    let raw: string | null;
    try {
      raw = await io.read(join(directory, name));
    } catch {
      throw storeUnavailable();
    }
    if (raw === null)
      return { version: 1, ...pick(key), comments: [], deletedIds: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw storeUnavailable();
    }
    const file = LiveShareCommentsFileSchema.safeParse(parsed);
    // A digest collision, or a file moved under another chat's name.
    if (
      !file.success ||
      file.data.projectId !== key.projectId ||
      file.data.entryId !== key.entryId ||
      file.data.chatId !== key.chatId
    )
      throw storeUnavailable();
    remember(name, file.data, Buffer.byteLength(raw));
    return file.data;
  };

  const save = async (
    key: LiveShareCommentChatKey,
    file: CommentsFile,
  ): Promise<void> => {
    const name = liveShareCommentsFileName(key);
    const contents = `${JSON.stringify(file)}\n`;
    try {
      await io.write(join(directory, name), contents);
    } catch {
      forget(name);
      throw storeUnavailable();
    }
    remember(name, file, Buffer.byteLength(contents));
  };

  return {
    list: (key) => serialized(key, async () => (await load(key)).comments),
    get: (key, commentId) =>
      serialized(
        key,
        async () =>
          (await load(key)).comments.find(
            (comment) => comment.commentId === commentId,
          ) ?? null,
      ),
    create: (key, comment) =>
      serialized(key, async () => {
        const file = await load(key);
        const existing = file.comments.find(
          (entry) => entry.commentId === comment.commentId,
        );
        if (existing) {
          if (existing.grantId !== comment.grantId)
            throw liveShareCommentNotFound();
          return { comment: existing, created: false };
        }
        if (file.deletedIds.includes(comment.commentId))
          throw liveShareCommentNotFound();
        if (file.comments.length >= LIVE_SHARE_COMMENTS_PER_CHAT)
          throw new CanopyOperationError({
            kind: 'resource_exhausted',
            code: LIVE_SHARE_COMMENT_ERROR_CODES.chatFull,
            message: "This chat can't take more messages.",
            retry: { kind: 'never' },
          });
        await save(key, { ...file, comments: [...file.comments, comment] });
        return { comment, created: true };
      }),
    delete: (key, commentId, allowed) =>
      serialized(key, async () => {
        const file = await load(key);
        const comment = file.comments.find(
          (entry) => entry.commentId === commentId,
        );
        if (!comment) return null;
        allowed(comment);
        await save(key, {
          ...file,
          comments: file.comments.filter((entry) => entry !== comment),
          deletedIds: [...file.deletedIds, commentId].slice(
            -LIVE_SHARE_COMMENT_DELETED_IDS_KEPT,
          ),
        });
        return comment;
      }),
  };
}

function pick(key: LiveShareCommentChatKey): LiveShareCommentChatKey {
  return {
    projectId: key.projectId,
    entryId: key.entryId,
    chatId: key.chatId,
  };
}
