import {
  CORE_LIVE_SHARE_COMMENT_INSTRUCTION_DEFINITIONS,
  CORE_LIVE_SHARE_COMMENT_QUERY_DEFINITIONS,
  CORE_LIVE_SHARE_COMMENT_STREAM_DEFINITIONS,
  LIVE_SHARE_COMMENT_ERROR_CODES,
  LIVE_SHARE_COMMENT_MAX_BYTES,
  LIVE_SHARE_COMMENTS_PER_MINUTE,
  type LiveShareComment,
  type LiveShareCommentChange,
} from '@canopy/protocol/canopy-core';
import { formatLiveShareQuote } from '@canopy/protocol/untrusted-quote';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  liveShareCommentNotFound,
  type LiveShareCommentChatKey,
  type LiveShareCommentStore,
  type LiveShareStoredComment,
} from './comment-store';
import type { LiveShareHostGrantStore } from './host-grant-store';
import {
  LIVE_SHARE_READMIT_INTERVAL_MS,
  liveShareStreamEndError,
  readmitWhileOpen,
  type LiveShareAdmit,
} from './host-module';

/**
 * `core.liveShareComment.*` (CAN-10119, D8, D13): what live share viewers
 * write in a shared chat, kept in the host's comment store and broadcast to
 * every viewer of the entry. Viewer calls admit the relay's attestation
 * again first (the same admission as `core.liveShareHost.*`), so a removed
 * grant, share or entry can't read, write or delete. Open event streams are
 * admitted again every 15 seconds.
 *
 * Nothing here reaches an agent. The only way a comment's text leaves for
 * one is `owner.quote`, which the owner's own Send calls with the id of the
 * comment the owner attached, and which returns it wrapped as untrusted,
 * attributed data.
 */

export interface LiveShareCommentModuleOptions {
  readonly admit: LiveShareAdmit;
  readonly grants: Pick<LiveShareHostGrantStore, 'viewers'>;
  readonly comments: LiveShareCommentStore;
  readonly now?: () => Date;
  readonly readmitIntervalMs?: number;
}

/** The name a comment carries when the owner entered none for its grant. */
const UNLABELLED_VIEWER = 'Viewer';

type EntryListener = (change: {
  readonly kind: 'created' | 'deleted';
  readonly comment: LiveShareStoredComment;
  readonly chatId: string;
}) => void;

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * A sliding one-minute window per grant, one viewer on one share (D13: 30
 * a minute). A create that fails, or that the store finds already written,
 * gives its slot back.
 */
function createCommentLimiter(now: () => number): {
  take(key: string): number | null;
  refund(key: string, at: number): void;
} {
  const windows = new Map<string, number[]>();
  return {
    take: (key) => {
      const at = now();
      const recent = (windows.get(key) ?? []).filter((t) => at - t < 60_000);
      if (recent.length >= LIVE_SHARE_COMMENTS_PER_MINUTE) {
        windows.set(key, recent);
        return null;
      }
      recent.push(at);
      windows.set(key, recent);
      if (windows.size > 4_096) {
        for (const [entry, times] of windows)
          if (times.every((t) => at - t >= 60_000)) windows.delete(entry);
      }
      return at;
    },
    refund: (key, at) => {
      const recent = windows.get(key);
      const index = recent?.indexOf(at) ?? -1;
      if (recent && index !== -1) recent.splice(index, 1);
    },
  };
}

function project(
  comment: LiveShareStoredComment,
  chatId: string,
  activeGrants: ReadonlyMap<string, unknown>,
  ownGrantId: string | null,
): LiveShareComment {
  return {
    commentId: comment.commentId,
    chatId,
    anchorMessageId: comment.anchorMessageId,
    authorName: comment.authorName,
    authorRemoved: !activeGrants.has(comment.grantId),
    own: ownGrantId !== null && comment.grantId === ownGrantId,
    body: comment.body,
    createdAt: comment.createdAt,
  };
}

/** An attached comment, wrapped for the owner's turn. */
export interface LiveShareQuote {
  readonly commentId: string;
  readonly authorName: string;
  /** Attributed, untrusted data inside a `<system_instruction>`. */
  readonly text: string;
}

export interface LiveShareQuotes {
  /**
   * The comment from this chat's own store, wrapped as attributed,
   * untrusted data; `notFound` when this chat has no such comment.
   */
  quote(
    key: LiveShareCommentChatKey,
    commentId: string,
  ): Promise<LiveShareQuote>;
}

/**
 * The one place a comment's text leaves for an agent (CAN-10119, CAN-10172):
 * `core.liveShareComment.owner.quote`, and core-daemon's own send route.
 */
export function createLiveShareQuotes(
  comments: Pick<LiveShareCommentStore, 'get'>,
): LiveShareQuotes {
  return {
    quote: async (key, commentId) => {
      const comment = await comments.get(key, commentId.toLowerCase());
      if (!comment) throw liveShareCommentNotFound();
      return {
        commentId: comment.commentId,
        authorName: comment.authorName,
        text: formatLiveShareQuote(comment),
      };
    },
  };
}

export function createLiveShareCommentModule(
  options: LiveShareCommentModuleOptions,
): RuntimeModule {
  const { admit, grants, comments } = options;
  const now = options.now ?? ((): Date => new Date());
  const limiter = createCommentLimiter(() => now().getTime());
  const quotes = createLiveShareQuotes(comments);
  const listeners = new Map<string, Set<EntryListener>>();
  const entryKey = (projectId: string, entryId: string): string =>
    `${projectId}\0${entryId}`;

  const broadcast = (
    key: LiveShareCommentChatKey,
    kind: 'created' | 'deleted',
    comment: LiveShareStoredComment,
  ): void => {
    for (const listener of listeners.get(
      entryKey(key.projectId, key.entryId),
    ) ?? [])
      listener({ kind, comment, chatId: key.chatId });
  };

  const listFor = async (
    key: LiveShareCommentChatKey,
    ownGrantId: string | null,
  ): Promise<{ comments: LiveShareComment[] }> => {
    const [stored, active] = await Promise.all([
      comments.list(key),
      grants.viewers(key.projectId, key.entryId),
    ]);
    return {
      comments: stored.map((comment) =>
        project(comment, key.chatId, active, ownGrantId),
      ),
    };
  };

  const ownerDelete = async (
    key: LiveShareCommentChatKey,
    commentId: string,
  ): Promise<{ deleted: boolean }> => {
    const deleted = await comments.delete(key, commentId, () => undefined);
    if (deleted) broadcast(key, 'deleted', deleted);
    return { deleted: deleted !== null };
  };

  return defineRuntimeModule({
    name: 'core.liveShareComment',
    plane: 'core',
    definitions: {
      queries: CORE_LIVE_SHARE_COMMENT_QUERY_DEFINITIONS,
      instructions: CORE_LIVE_SHARE_COMMENT_INSTRUCTION_DEFINITIONS,
      streams: CORE_LIVE_SHARE_COMMENT_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.liveShareComment.viewer.list': async ({ viewer, chatId }) => {
          const scope = await admit(viewer);
          return listFor(
            { projectId: scope.projectId, entryId: scope.entryId, chatId },
            viewer.grantId,
          );
        },
        'core.liveShareComment.owner.list': (key) => listFor(key, null),
        'core.liveShareComment.owner.quote': ({ commentId, ...key }) =>
          quotes.quote(key, commentId),
      },
      instructions: {
        'core.liveShareComment.viewer.create': async ({
          viewer,
          chatId,
          commentId: givenId,
          body,
          anchorMessageId,
        }) => {
          // Ids are kept lowercase, as the owner's quote marker names them.
          const commentId = givenId.toLowerCase();
          const scope = await admit(viewer);
          if (utf8Length(body) > LIVE_SHARE_COMMENT_MAX_BYTES)
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              code: LIVE_SHARE_COMMENT_ERROR_CODES.tooLarge,
              message: 'That message is too long.',
              retry: { kind: 'never' },
            });
          const key = {
            projectId: scope.projectId,
            entryId: scope.entryId,
            chatId,
          };
          const active = await grants.viewers(scope.projectId, scope.entryId);
          const existing = await comments.get(key, commentId);
          // A retry of a create that already landed isn't counted again.
          const retried = existing?.grantId === viewer.grantId;
          const slot = retried ? null : limiter.take(viewer.grantId);
          if (!retried && slot === null)
            throw new CanopyOperationError({
              kind: 'resource_exhausted',
              code: LIVE_SHARE_COMMENT_ERROR_CODES.rateLimited,
              message: 'Too many messages. Try again in a minute.',
              retry: { kind: 'same_request', delayMs: 10_000 },
            });
          let stored: Awaited<ReturnType<typeof comments.create>>;
          try {
            stored = await comments.create(key, {
              commentId,
              grantId: viewer.grantId,
              userId: viewer.userId,
              authorName: active.get(viewer.grantId) ?? UNLABELLED_VIEWER,
              anchorMessageId: anchorMessageId ?? null,
              body,
              createdAt: now().toISOString(),
            });
          } catch (error) {
            if (slot !== null) limiter.refund(viewer.grantId, slot);
            throw error;
          }
          const { comment, created } = stored;
          if (created) broadcast(key, 'created', comment);
          // A concurrent retry the store wrote once costs one slot.
          else if (slot !== null) limiter.refund(viewer.grantId, slot);
          return { comment: project(comment, chatId, active, viewer.grantId) };
        },
        'core.liveShareComment.viewer.delete': async ({
          viewer,
          chatId,
          commentId,
        }) => {
          const scope = await admit(viewer);
          const key = {
            projectId: scope.projectId,
            entryId: scope.entryId,
            chatId,
          };
          const deleted = await comments.delete(
            key,
            commentId.toLowerCase(),
            (comment) => {
              if (
                comment.grantId !== viewer.grantId ||
                comment.userId !== viewer.userId
              )
                throw new CanopyOperationError({
                  kind: 'permission_denied',
                  code: LIVE_SHARE_COMMENT_ERROR_CODES.notAuthor,
                  message: 'You can delete only your own messages.',
                  retry: { kind: 'never' },
                });
            },
          );
          if (deleted) broadcast(key, 'deleted', deleted);
          return { deleted: deleted !== null };
        },
        'core.liveShareComment.owner.delete': ({ commentId, ...key }) =>
          ownerDelete(key, commentId.toLowerCase()),
      },
      streams: {
        'core.liveShareComment.viewer.events': async (
          { viewer },
          context,
          sink,
        ) => {
          const scope = await admit(viewer);
          const key = entryKey(scope.projectId, scope.entryId);
          let ended = false;
          const listener: EntryListener = ({ kind, comment, chatId }) => {
            if (ended || context.signal.aborted) return;
            const emit = (change: LiveShareCommentChange): void => {
              sink.emit({ occurredAt: now().toISOString(), change });
            };
            if (kind === 'deleted') {
              emit({
                type: 'comment.deleted',
                chatId,
                commentId: comment.commentId,
              });
              return;
            }
            // The author was on the list when it was written.
            emit({
              type: 'comment.created',
              comment: project(
                comment,
                chatId,
                new Map([[comment.grantId, null]]),
                viewer.grantId,
              ),
            });
          };
          const entryListeners = listeners.get(key) ?? new Set();
          entryListeners.add(listener);
          listeners.set(key, entryListeners);
          const unlisten = (): void => {
            entryListeners.delete(listener);
            if (entryListeners.size === 0) listeners.delete(key);
          };
          const stop = readmitWhileOpen({
            admit: () => admit(viewer),
            intervalMs:
              options.readmitIntervalMs ?? LIVE_SHARE_READMIT_INTERVAL_MS,
            signal: context.signal,
            end: (error) => {
              if (ended) return;
              ended = true;
              unlisten();
              sink.end('error', liveShareStreamEndError(error));
            },
          });
          return (): void => {
            ended = true;
            stop();
            unlisten();
          };
        },
      },
    },
  });
}
