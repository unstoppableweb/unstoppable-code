import {
  LIVE_SHARE_COMMENT_ERROR_CODES,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { LiveShareViewerCommentCall } from '../canopy-runtime/daemon-live-share-comment-route';

/*
 * A viewer's comment calls as the relay transport forwards them (CAN-10119).
 * Core-daemon admits the viewer and keeps the store; this adds what only the
 * chat host knows today: a viewer writes and reads messages only in a chat
 * the share shows them (the admitted `core.liveShareTranscript.chats.list`,
 * served in process until CAN-10172), so a hidden chat, or another entry's,
 * takes none. Every write that lands tells the owner's windows.
 */

export type LiveShareViewerCommentOperation =
  LiveShareViewerCommentCall['operation'];

export interface LiveShareCommentForwardingPorts {
  /** The chats the share shows this viewer, admitted again. */
  readonly sharedChatIds: (
    viewer: LiveShareViewerIdentity,
  ) => Promise<ReadonlySet<string>>;
  /** The call in core-daemon, under the relay's attestation only. */
  readonly call: (
    viewer: LiveShareViewerIdentity,
    call: LiveShareViewerCommentCall,
  ) => Promise<unknown>;
  /** A comment in this chat was written or deleted. */
  readonly changed: (chatId: string) => void;
}

/**
 * The shared chat set, reused per grant for a short while and bounded per
 * read: a burst of messages or events lists the chats once, and a stalled
 * read refuses instead of holding later ones. Core-daemon still admits every
 * call, so a removed grant is refused whatever this returns.
 */
export function cachedSharedChatIds(
  read: (viewer: LiveShareViewerIdentity) => Promise<ReadonlySet<string>>,
  options: { readonly ttlMs?: number; readonly timeoutMs?: number } = {},
): (viewer: LiveShareViewerIdentity) => Promise<ReadonlySet<string>> {
  const ttlMs = options.ttlMs ?? 2_000;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const recent = new Map<
    string,
    { at: number; ids: Promise<ReadonlySet<string>> }
  >();
  return (viewer) => {
    const at = Date.now();
    for (const [key, entry] of recent)
      if (at - entry.at >= ttlMs) recent.delete(key);
    const cached = recent.get(viewer.grantId);
    if (cached) return cached.ids;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ids = Promise.race([
      read(viewer),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('The shared chats took too long to list.')),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    // A failed read is never reused.
    ids.catch(() => {
      if (recent.get(viewer.grantId)?.ids === ids)
        recent.delete(viewer.grantId);
    });
    recent.set(viewer.grantId, { at, ids });
    return ids;
  };
}

function text(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  return typeof value === 'string' ? value : '';
}

async function assertSharedChat(
  ports: LiveShareCommentForwardingPorts,
  viewer: LiveShareViewerIdentity,
  chatId: string,
): Promise<void> {
  if (!(await ports.sharedChatIds(viewer)).has(chatId))
    throw new CanopyOperationError({
      kind: 'not_found',
      code: LIVE_SHARE_COMMENT_ERROR_CODES.chatNotShared,
      message: "This chat isn't shared.",
      retry: { kind: 'never' },
    });
}

export async function forwardLiveShareCommentCall(
  ports: LiveShareCommentForwardingPorts,
  viewer: LiveShareViewerIdentity,
  operation: LiveShareViewerCommentOperation,
  params: Record<string, unknown>,
): Promise<unknown> {
  const chatId = text(params, 'chatId');
  switch (operation) {
    case 'core.liveShareComment.viewer.list':
      await assertSharedChat(ports, viewer, chatId);
      return ports.call(viewer, { operation, chatId });
    case 'core.liveShareComment.viewer.create': {
      await assertSharedChat(ports, viewer, chatId);
      const anchor = params.anchorMessageId;
      const result = await ports.call(viewer, {
        operation,
        chatId,
        commentId: text(params, 'commentId'),
        body: text(params, 'body'),
        anchorMessageId: typeof anchor === 'string' ? anchor : null,
      });
      ports.changed(chatId);
      return result;
    }
    case 'core.liveShareComment.viewer.delete': {
      await assertSharedChat(ports, viewer, chatId);
      const result = await ports.call(viewer, {
        operation,
        chatId,
        commentId: text(params, 'commentId'),
      });
      if (
        typeof result === 'object' &&
        result !== null &&
        'deleted' in result &&
        result.deleted === true
      )
        ports.changed(chatId);
      return result;
    }
  }
}

/** The chat a comment event is about, or null for a malformed item. */
function eventChatId(item: unknown): string | null {
  if (typeof item !== 'object' || item === null || !('change' in item))
    return null;
  const change: unknown = item.change;
  if (typeof change !== 'object' || change === null) return null;
  if ('chatId' in change && typeof change.chatId === 'string')
    return change.chatId;
  if (
    'comment' in change &&
    typeof change.comment === 'object' &&
    change.comment !== null &&
    'chatId' in change.comment &&
    typeof change.comment.chatId === 'string'
  )
    return change.comment.chatId;
  return null;
}

/**
 * A viewer's comment events, passed on only for chats the share shows them
 * (core-daemon broadcasts per entry). Items keep their order: each waits
 * for the one before it to be checked. When the chat list can't be read,
 * `onFail` ends the stream rather than dropping the event unseen: the
 * viewer's session reconnects and lists the chat's messages again.
 */
export function filterLiveShareCommentEvents(
  ports: Pick<LiveShareCommentForwardingPorts, 'sharedChatIds'>,
  viewer: LiveShareViewerIdentity,
  onItem: (item: unknown) => void,
  onFail: () => void = () => undefined,
): (item: unknown) => void {
  let chain: Promise<void> = Promise.resolve();
  let failed = false;
  return (item) => {
    chain = chain.then(async () => {
      if (failed) return;
      const chatId = eventChatId(item);
      if (chatId === null) return;
      const shared = await ports.sharedChatIds(viewer).catch(() => null);
      if (shared === null) {
        failed = true;
        onFail();
        return;
      }
      if (!shared.has(chatId)) return;
      // An item the stream fails to send never stops the ones after it.
      try {
        onItem(item);
      } catch {
        // The stream reports its own failure; this chain keeps going.
      }
    });
  };
}
