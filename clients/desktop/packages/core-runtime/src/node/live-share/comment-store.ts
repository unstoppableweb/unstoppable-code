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

export const LIVE_SHARE_COMMENTS_DIRECTORY = join('live-share', 'comments');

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
  create(
    key: LiveShareCommentChatKey,
    comment: LiveShareStoredComment,
  ): Promise<{ comment: LiveShareStoredComment; created: boolean }>;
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
