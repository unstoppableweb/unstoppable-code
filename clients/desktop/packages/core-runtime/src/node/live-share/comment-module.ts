import {
  CORE_LIVE_SHARE_COMMENT_INSTRUCTION_DEFINITIONS,
  CORE_LIVE_SHARE_COMMENT_QUERY_DEFINITIONS,
  CORE_LIVE_SHARE_COMMENT_STREAM_DEFINITIONS,
  LIVE_SHARE_COMMENT_ERROR_CODES,
  LIVE_SHARE_COMMENT_MAX_BYTES,
  LIVE_SHARE_COMMENTS_PER_MINUTE,
  LIVE_SHARE_OWNER_COMMENT_GRANT_ID,
  LIVE_SHARE_OWNER_COMMENT_USER_ID,
  type LiveShareComment,
  type LiveShareCommentChange,
  type LiveShareViewerHereItem,
} from '@canopy/protocol/canopy-core';
import { liveSharePersonKey } from '@canopy/protocol/live-share';
import {
  formatLiveShareOwnerRoomMessage,
  formatLiveShareQuote,
} from '@canopy/protocol/untrusted-quote';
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
import {
  liveShareNotAdmitted,
  type LiveShareHostGrantStore,
} from './host-grant-store';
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
 *
 * Room mode (CAN-10563): the owner writes room messages too
 * (`owner.create`), stored under a grant id no viewer holds. Who is in
 * which chat lives here in memory only: a viewer is in a chat while its
 * `viewer.here` stream for that chat is open, and the owner reads it with
 * `owner.here`. Nothing about presence is written to disk.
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

/** One open `viewer.here` stream: that viewer is in that chat now. */
interface HereRow {
  readonly grantId: string;
  readonly chatId: string;
}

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

function byOwner(comment: LiveShareStoredComment): boolean {
  return comment.grantId === LIVE_SHARE_OWNER_COMMENT_GRANT_ID;
}

/**
 * A comment as a caller receives it. The owner's own room messages carry
 * `byOwner` (main drops it for a viewer on an earlier version) and their
 * author is never removed.
 */
function project(
  comment: LiveShareStoredComment,
  chatId: string,
  activeGrants: ReadonlyMap<string, unknown>,
  ownGrantId: string | null,
): LiveShareComment {
  const owners = byOwner(comment);
  return {
    commentId: comment.commentId,
    chatId,
    anchorMessageId: comment.anchorMessageId,
    authorName: comment.authorName,
    authorRemoved: !owners && !activeGrants.has(comment.grantId),
    own: ownGrantId !== null && comment.grantId === ownGrantId,
    body: comment.body,
    createdAt: comment.createdAt,
    ...(owners && { byOwner: true as const }),
  };
}

/** An attached comment, wrapped for the owner's turn. */
export interface LiveShareQuote {
  readonly commentId: string;
  readonly authorName: string;
  /**
   * Attributed, untrusted data inside a `<system_instruction>`; for the
   * owner's own room message, their own words.
   */
  readonly text: string;
  /** The message's length in UTF-8 bytes, for the room attach budget. */
  readonly bodyBytes: number;
  readonly byOwner?: true;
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
      // The owner's own room message is their request, not another
      // person's text (CAN-10563).
      const owners = byOwner(comment);
      return {
        commentId: comment.commentId,
        authorName: comment.authorName,
        text: owners
          ? formatLiveShareOwnerRoomMessage(comment)
          : formatLiveShareQuote(comment),
        bodyBytes: utf8Length(comment.body),
        ...(owners && { byOwner: true as const }),
      };
    },
  };
}

export function createLiveShareCommentModule(
  options: LiveShareCommentModuleOptions,
): RuntimeModule {
  const { grants, comments } = options;
  // The owner's room messages are stored under a reserved grant id; no
  // viewer is ever admitted under it, whatever the grant list says, so a
  // viewer's message can never read as the owner's (CAN-10563).
  const admit: LiveShareAdmit = (viewer) =>
    viewer.grantId === LIVE_SHARE_OWNER_COMMENT_GRANT_ID
      ? Promise.reject(liveShareNotAdmitted())
      : options.admit(viewer);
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

  /**
   * Writes one message, a viewer's or the owner's: the size limit, one
   * slot of the author's per-minute budget (a retry of one already written
   * takes none), then the store, which broadcasts a new one to the entry.
   */
  const create = async (params: {
    readonly key: LiveShareCommentChatKey;
    readonly author: {
      readonly grantId: string;
      readonly userId: string;
      readonly authorName: string;
    };
    /** Whose per-minute budget the message takes. */
    readonly budget: string;
    readonly commentId: string;
    readonly body: string;
    readonly anchorMessageId: string | null;
  }): Promise<LiveShareStoredComment> => {
    const { key, author } = params;
    if (utf8Length(params.body) > LIVE_SHARE_COMMENT_MAX_BYTES)
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        code: LIVE_SHARE_COMMENT_ERROR_CODES.tooLarge,
        message: 'That message is too long.',
        retry: { kind: 'never' },
      });
    const existing = await comments.get(key, params.commentId);
    // A retry of a create that already landed isn't counted again.
    const retried = existing?.grantId === author.grantId;
    const slot = retried ? null : limiter.take(params.budget);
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
        commentId: params.commentId,
        grantId: author.grantId,
        userId: author.userId,
        authorName: author.authorName,
        anchorMessageId: params.anchorMessageId,
        body: params.body,
        createdAt: now().toISOString(),
      });
    } catch (error) {
      if (slot !== null) limiter.refund(params.budget, slot);
      throw error;
    }
    const { comment, created } = stored;
    if (created) broadcast(key, 'created', comment);
    // A concurrent retry the store wrote once costs one slot.
    else if (slot !== null) limiter.refund(params.budget, slot);
    return comment;
  };

  /**
   * Who is in which chat now (CAN-10563), per entry: one row per open
   * `viewer.here` stream. Memory only; a stream that closes, or fails its
   * admission again, leaves at once.
   */
  const here = new Map<string, Map<symbol, HereRow>>();
  const hereListeners = new Map<string, Set<() => void>>();
  const hereChanged = (key: string): void => {
    for (const listener of hereListeners.get(key) ?? []) listener();
  };
  const hereRows = (key: string): HereRow[] => [
    ...(here.get(key)?.values() ?? []),
  ];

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
        // The owner's own room messages read as theirs (CAN-10563).
        'core.liveShareComment.owner.list': (key) =>
          listFor(key, LIVE_SHARE_OWNER_COMMENT_GRANT_ID),
        'core.liveShareComment.owner.here': async ({ projectId, entryId }) => {
          const active = await grants.viewers(projectId, entryId);
          const seen = new Set<string>();
          const people: { viewerId: string; chatId: string }[] = [];
          for (const row of hereRows(entryKey(projectId, entryId))) {
            const id = `${row.grantId}\0${row.chatId}`;
            if (!active.has(row.grantId) || seen.has(id)) continue;
            seen.add(id);
            people.push({ viewerId: row.grantId, chatId: row.chatId });
          }
          return { people };
        },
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
          const scope = await admit(viewer);
          const key = {
            projectId: scope.projectId,
            entryId: scope.entryId,
            chatId,
          };
          const active = await grants.viewers(scope.projectId, scope.entryId);
          const comment = await create({
            key,
            author: {
              grantId: viewer.grantId,
              userId: viewer.userId,
              authorName: active.get(viewer.grantId) ?? UNLABELLED_VIEWER,
            },
            budget: viewer.grantId,
            // Ids are kept lowercase, as the owner's quote marker names them.
            commentId: givenId.toLowerCase(),
            body,
            anchorMessageId: anchorMessageId ?? null,
          });
          return { comment: project(comment, chatId, active, viewer.grantId) };
        },
        'core.liveShareComment.owner.create': async ({
          projectId,
          entryId,
          chatId,
          commentId,
          body,
          authorName,
        }) => {
          const active = await grants.viewers(projectId, entryId);
          // Room messages belong to a shared entry; anywhere else nobody
          // would read them.
          if (active.size === 0)
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: LIVE_SHARE_COMMENT_ERROR_CODES.notShared,
              message: "This chat isn't shared.",
              retry: { kind: 'never' },
            });
          const comment = await create({
            key: { projectId, entryId, chatId },
            author: {
              grantId: LIVE_SHARE_OWNER_COMMENT_GRANT_ID,
              userId: LIVE_SHARE_OWNER_COMMENT_USER_ID,
              authorName,
            },
            budget: `owner\0${entryKey(projectId, entryId)}`,
            commentId: commentId.toLowerCase(),
            body,
            anchorMessageId: null,
          });
          return {
            comment: project(
              comment,
              chatId,
              active,
              LIVE_SHARE_OWNER_COMMENT_GRANT_ID,
            ),
          };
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
        'core.liveShareComment.viewer.here': async (
          { viewer, chatId },
          context,
          sink,
        ) => {
          const scope = await admit(viewer);
          const key = entryKey(scope.projectId, scope.entryId);
          const token = Symbol('here');
          let ended = false;
          let last: string | null = null;
          let chain: Promise<void> = Promise.resolve();
          // Who else is in this chat, by the keys the hello names people
          // by; sent again only when that changes.
          const send = (): void => {
            chain = chain.then(async () => {
              if (ended || context.signal.aborted) return;
              const active = await grants.viewers(
                scope.projectId,
                scope.entryId,
              );
              const emails = new Set<string>();
              for (const row of hereRows(key)) {
                const email = active.get(row.grantId);
                if (
                  row.chatId === chatId &&
                  row.grantId !== viewer.grantId &&
                  typeof email === 'string'
                )
                  emails.add(email);
              }
              const people = (
                await Promise.all(
                  [...emails].map((email) =>
                    liveSharePersonKey(scope.shareId, email),
                  ),
                )
              ).sort();
              const signature = people.join(',');
              if (ended || context.signal.aborted || signature === last) return;
              last = signature;
              const item: LiveShareViewerHereItem = {
                occurredAt: now().toISOString(),
                chatId,
                people,
              };
              sink.emit(item);
            });
            chain = chain.catch(() => undefined);
          };
          const rows = here.get(key) ?? new Map<symbol, HereRow>();
          rows.set(token, { grantId: viewer.grantId, chatId });
          here.set(key, rows);
          const entryListeners = hereListeners.get(key) ?? new Set();
          entryListeners.add(send);
          hereListeners.set(key, entryListeners);
          hereChanged(key);
          const leave = (): void => {
            if (!rows.delete(token)) return;
            if (rows.size === 0 && here.get(key) === rows) here.delete(key);
            entryListeners.delete(send);
            if (entryListeners.size === 0) hereListeners.delete(key);
            hereChanged(key);
          };
          const stop = readmitWhileOpen({
            admit: () => admit(viewer),
            intervalMs:
              options.readmitIntervalMs ?? LIVE_SHARE_READMIT_INTERVAL_MS,
            signal: context.signal,
            end: (error) => {
              if (ended) return;
              ended = true;
              leave();
              sink.end('error', liveShareStreamEndError(error));
            },
          });
          return (): void => {
            ended = true;
            stop();
            leave();
          };
        },
      },
    },
  });
}
