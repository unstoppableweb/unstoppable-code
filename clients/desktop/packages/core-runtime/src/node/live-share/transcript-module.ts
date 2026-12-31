import {
  CORE_LIVE_SHARE_TRANSCRIPT_QUERY_DEFINITIONS,
  CORE_LIVE_SHARE_TRANSCRIPT_STREAM_DEFINITIONS,
  type CoreChatEventsItem,
  type LiveShareHostScope,
  type LiveSharePendingApproval,
  type LiveShareTranscriptChange,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { redactSecrets } from '@canopy/protocol/secret-redaction';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherStreamHandlerMap,
} from '../../runtime/types';
import {
  LIVE_SHARE_READMIT_INTERVAL_MS,
  liveShareStreamEndError,
  readmitWhileOpen,
} from './host-module';
import {
  projectLiveShareChats,
  projectLiveShareMessage,
} from './transcript-projection';

/**
 * `core.liveShareTranscript.*` (CAN-10120, D1, D6): a viewer's read-only
 * view of the shared entry's chats. Each call admits the relay attestation
 * against the host's grant list first (`core.liveShareHost.viewer.admit`,
 * served by core-daemon), then reads only the admitted entry through the
 * chat source and projects what it returns. The events stream is admitted
 * again every 15 seconds and ends when that fails.
 */

export interface LiveShareChatSourceChat {
  readonly chatId: string;
  readonly title: string;
  readonly state: string;
  readonly createdAt: string;
}

export interface LiveShareRawApproval {
  readonly requestId: string;
  readonly chatId: string;
  readonly toolName: string;
  readonly summary: string;
}

/** The owner's own chat reads for one entry; never a viewer's input. */
export interface LiveShareChatSource {
  listChats(
    this: void,
    scope: LiveShareHostScope,
  ): Promise<readonly LiveShareChatSourceChat[]>;
  page(
    this: void,
    scope: LiveShareHostScope,
    chatId: string,
    before: number | undefined,
  ): Promise<{
    messages: readonly unknown[];
    before?: number;
    totalMessages: number;
    transcriptRevision: number;
  }>;
  subscribe(
    this: void,
    scope: LiveShareHostScope,
    onItem: (item: CoreChatEventsItem) => void,
    signal: AbortSignal,
    /** The owner's chat events ended; the viewer's stream ends with them. */
    onEnd: () => void,
  ): Promise<() => void>;
  pendingApprovals(
    this: void,
    scope: LiveShareHostScope,
  ): Promise<readonly LiveShareRawApproval[]>;
}

export interface LiveShareTranscriptModuleOptions {
  /** `core.liveShareHost.viewer.admit` through the daemon route. */
  readonly admit: (
    viewer: LiveShareViewerIdentity,
  ) => Promise<LiveShareHostScope>;
  readonly chats: LiveShareChatSource;
  readonly now?: () => Date;
  /** How often the open events stream is admitted again. */
  readonly readmitIntervalMs?: number;
}

function chatNotFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.liveShareTranscript.chatNotFound',
    message: 'That chat is not in this share.',
    retry: { kind: 'never' },
  });
}

/** Approvals of the listed chats only: a hidden chat's stay home too. */
function projectApprovals(
  approvals: readonly LiveShareRawApproval[],
  chats: readonly { readonly chatId: string }[],
): LiveSharePendingApproval[] {
  const listed = new Set(chats.map((chat) => chat.chatId));
  return approvals
    .filter((approval) => listed.has(approval.chatId))
    .map((approval) => ({
      requestId: approval.requestId,
      chatId: approval.chatId,
      toolName: redactSecrets(approval.toolName).slice(0, 256),
      summary: redactSecrets(approval.summary).slice(0, 1024),
    }));
}

/** The entry-level changes a raw core.chat.events item carries for a viewer. */
export function projectLiveShareChatEvent(
  scope: LiveShareHostScope,
  item: CoreChatEventsItem,
  chatIds: ReadonlySet<string>,
): { changes: LiveShareTranscriptChange[]; chatsChanged: boolean } {
  const changes: LiveShareTranscriptChange[] = [];
  let chatsChanged = false;
  if (item.projectId !== scope.projectId || item.worktreeId !== scope.entryId)
    return { changes, chatsChanged };
  for (const change of item.changes) {
    switch (change.type) {
      case 'tab.upserted':
      case 'tab.removed':
      case 'tab.metadata_patched':
      case 'tab.order_changed':
      case 'runtime.patched':
        chatsChanged = true;
        break;
      case 'message.upserted': {
        if (!chatIds.has(change.chatId)) {
          chatsChanged = true;
          break;
        }
        const message = projectLiveShareMessage(change.message);
        changes.push(
          message
            ? { type: 'message.upserted', chatId: change.chatId, message }
            : // A row now hidden from viewers reads as removed.
              {
                type: 'message.removed',
                chatId: change.chatId,
                messageId: change.message.id,
              },
        );
        break;
      }
      case 'message.removed':
        if (chatIds.has(change.chatId))
          changes.push({
            type: 'message.removed',
            chatId: change.chatId,
            messageId: change.messageId,
          });
        break;
      case 'messages.replaced': {
        // Like an upsert: an unlisted chat may have just become visible.
        if (!chatIds.has(change.chatId)) {
          chatsChanged = true;
          break;
        }
        const messages = change.messages.flatMap((raw) => {
          const message = projectLiveShareMessage(raw);
          return message ? [message] : [];
        });
        changes.push({
          type: 'messages.replaced',
          chatId: change.chatId,
          messages,
          // A row hidden from viewers reads as removed.
          removedMessageIds: [
            ...change.removedMessageIds,
            ...change.messages
              .filter((raw) => projectLiveShareMessage(raw) === null)
              .map((raw) => raw.id),
          ],
        });
        break;
      }
      default:
        break;
    }
  }
  return { changes, chatsChanged };
}

export interface LiveShareTranscriptHandlers {
  readonly queries: CanopyDispatcherHandlerMap<
    typeof CORE_LIVE_SHARE_TRANSCRIPT_QUERY_DEFINITIONS
  >;
  readonly streams: CanopyDispatcherStreamHandlerMap<
    typeof CORE_LIVE_SHARE_TRANSCRIPT_STREAM_DEFINITIONS
  >;
}

/** The handlers, for a host that registers them on its own dispatcher. */
export function createLiveShareTranscriptHandlers(
  options: LiveShareTranscriptModuleOptions,
): LiveShareTranscriptHandlers {
  const { admit, chats } = options;
  const now = options.now ?? ((): Date => new Date());

  const entryChats = async (
    scope: LiveShareHostScope,
  ): Promise<ReturnType<typeof projectLiveShareChats>> =>
    projectLiveShareChats(await chats.listChats(scope));

  /**
   * The entry's chat ids for a page read's membership check, reused for two
   * seconds so a viewer paging through a chat doesn't list every chat again
   * on each call.
   */
  const recentChatIds = new Map<
    string,
    { at: number; ids: ReadonlySet<string> }
  >();
  const entryChatIds = async (
    scope: LiveShareHostScope,
  ): Promise<ReadonlySet<string>> => {
    const key = `${scope.projectId}\0${scope.entryId}`;
    const at = now().getTime();
    const cached = recentChatIds.get(key);
    if (cached && at - cached.at < 2_000) return cached.ids;
    const ids = new Set((await entryChats(scope)).map((chat) => chat.chatId));
    recentChatIds.set(key, { at, ids });
    if (recentChatIds.size > 256) recentChatIds.clear();
    return ids;
  };

  /**
   * The chat list and approvals a viewer opens with, shared for a second
   * per entry: every viewer's reconnect asks for it, and each read lists
   * every chat. Live changes arrive on the stream in between.
   */
  const recentListings = new Map<
    string,
    {
      at: number;
      listing: Promise<{
        chats: ReturnType<typeof projectLiveShareChats>;
        approvals: LiveSharePendingApproval[];
      }>;
    }
  >();
  const entryListing = (
    scope: LiveShareHostScope,
  ): Promise<{
    chats: ReturnType<typeof projectLiveShareChats>;
    approvals: LiveSharePendingApproval[];
  }> => {
    const key = `${scope.projectId}\0${scope.entryId}`;
    const at = now().getTime();
    // Stale listings go as soon as anyone asks, not only at the size cap.
    for (const [entry, value] of recentListings)
      if (at - value.at >= 1_000) recentListings.delete(entry);
    const cached = recentListings.get(key);
    if (cached) return cached.listing;
    const listing = Promise.all([
      entryChats(scope),
      chats.pendingApprovals(scope),
    ]).then(([list, approvals]) => ({
      chats: list,
      approvals: projectApprovals(approvals, list),
    }));
    // A failed read is not reused.
    listing.catch(() => {
      if (recentListings.get(key)?.listing === listing)
        recentListings.delete(key);
    });
    recentListings.set(key, { at, listing });
    // A backstop only: the sweep above already drops stale listings.
    if (recentListings.size > 256) recentListings.clear();
    return listing;
  };

  return {
    queries: {
      'core.liveShareTranscript.chats.list': async ({ viewer }) => {
        const scope = await admit(viewer);
        return entryListing(scope);
      },
      'core.liveShareTranscript.page': async ({ viewer, chatId, before }) => {
        const scope = await admit(viewer);
        if (!(await entryChatIds(scope)).has(chatId)) throw chatNotFound();
        const page = await chats.page(scope, chatId, before);
        return {
          messages: page.messages.flatMap((raw) => {
            const message = projectLiveShareMessage(raw);
            return message ? [message] : [];
          }),
          ...(page.before !== undefined && { before: page.before }),
          totalMessages: page.totalMessages,
          transcriptRevision: page.transcriptRevision,
        };
      },
    },
    streams: {
      'core.liveShareTranscript.events': async ({ viewer }, context, sink) => {
        const scope = await admit(viewer);
        let chatIds = new Set(
          (await entryChats(scope)).map((chat) => chat.chatId),
        );
        // Once the stream ended (or was closed), nothing more goes out.
        let ended = false;
        const live = (): boolean => !ended && !context.signal.aborted;
        const endWith = (error: Parameters<typeof sink.end>[1]): void => {
          if (!live()) return;
          ended = true;
          sink.end('error', error);
        };
        let refreshing: Promise<void> | null = null;
        // At most one list read every two seconds: a chat that keeps
        // streaming while off the list (archived) can't drive one per event.
        let lastRefreshAt = 0;
        let trailing: ReturnType<typeof setTimeout> | null = null;
        const refreshChats = (): void => {
          if (refreshing || trailing) return;
          const wait = lastRefreshAt + 2_000 - now().getTime();
          if (wait > 0) {
            trailing = setTimeout(() => {
              trailing = null;
              if (live()) refreshChats();
            }, wait);
            trailing.unref?.();
            return;
          }
          lastRefreshAt = now().getTime();
          refreshing = Promise.all([
            entryChats(scope),
            chats.pendingApprovals(scope),
          ])
            .then(([list, approvals]) => {
              if (!live()) return;
              chatIds = new Set(list.map((chat) => chat.chatId));
              sink.emit({
                occurredAt: now().toISOString(),
                changes: [
                  { type: 'chats.replaced', chats: list },
                  {
                    type: 'approvals.replaced',
                    approvals: projectApprovals(approvals, list),
                  },
                ],
              });
            })
            .catch(() => {
              endWith({
                kind: 'unavailable',
                message: "The shared chats couldn't be read.",
                retry: { kind: 'same_request', delayMs: 5_000 },
              });
            })
            .finally(() => {
              refreshing = null;
            });
        };
        const close = await chats.subscribe(
          scope,
          (item) => {
            if (!live()) return;
            const { changes, chatsChanged } = projectLiveShareChatEvent(
              scope,
              item,
              chatIds,
            );
            if (changes.length > 0)
              sink.emit({ occurredAt: now().toISOString(), changes });
            if (chatsChanged) refreshChats();
          },
          context.signal,
          () => {
            endWith({
              kind: 'unavailable',
              message: 'The shared chats stopped updating.',
              retry: { kind: 'same_request', delayMs: 5_000 },
            });
          },
        );
        let closed = false;
        const closeOnce = (): void => {
          if (closed) return;
          closed = true;
          close();
        };
        const stop = readmitWhileOpen({
          admit: () => admit(viewer),
          intervalMs:
            options.readmitIntervalMs ?? LIVE_SHARE_READMIT_INTERVAL_MS,
          signal: context.signal,
          end: (error) => {
            closeOnce();
            endWith(liveShareStreamEndError(error));
          },
        });
        return (): void => {
          ended = true;
          stop();
          if (trailing) clearTimeout(trailing);
          closeOnce();
        };
      },
    },
  };
}

export function createLiveShareTranscriptModule(
  options: LiveShareTranscriptModuleOptions,
): RuntimeModule {
  const handlers = createLiveShareTranscriptHandlers(options);
  return defineRuntimeModule({
    name: 'core.liveShareTranscript',
    plane: 'core',
    definitions: {
      queries: CORE_LIVE_SHARE_TRANSCRIPT_QUERY_DEFINITIONS,
      instructions: {},
      streams: CORE_LIVE_SHARE_TRANSCRIPT_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: handlers.queries,
      instructions: {},
      streams: handlers.streams,
    },
  });
}
