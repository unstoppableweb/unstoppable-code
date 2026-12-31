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

export interface LiveShareCommentModuleOptions {
  readonly admit: LiveShareAdmit;
  readonly grants: Pick<LiveShareHostGrantStore, 'viewers'>;
  readonly comments: LiveShareCommentStore;
  readonly now?: () => Date;
  readonly readmitIntervalMs?: number;
}

const UNLABELLED_VIEWER = 'Viewer';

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

export interface LiveShareQuote {
  readonly commentId: string;
  readonly authorName: string;
  readonly text: string;
  readonly bodyBytes: number;
  readonly byOwner?: true;
}

export interface LiveShareQuotes {
  quote(
    key: LiveShareCommentChatKey,
    commentId: string,
  ): Promise<LiveShareQuote>;
}

export function createLiveShareQuotes(
  comments: Pick<LiveShareCommentStore, 'get'>,
): LiveShareQuotes {
  return {
    quote: async (key, commentId) => {
      const comment = await comments.get(key, commentId.toLowerCase());
      if (!comment) throw liveShareCommentNotFound();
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

  const create = async (params: {
    readonly key: LiveShareCommentChatKey;
    readonly author: {
      readonly grantId: string;
      readonly userId: string;
      readonly authorName: string;
    };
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
    else if (slot !== null) limiter.refund(params.budget, slot);
    return comment;
  };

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
