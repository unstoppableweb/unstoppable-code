import {
  LIVE_SHARE_COMMENT_ERROR_CODES,
  type LiveShareViewerHereItem,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { LiveShareViewerCommentCall } from '../canopy-runtime/daemon-live-share-comment-route';

/*
 * A viewer's comment calls as the relay transport forwards them (CAN-10119).
 * Core-daemon admits the viewer and keeps the store; this adds what only the
 * chat host knows today: a viewer writes and reads messages only in a chat
 * the share shows them (the admitted `core.liveShareTranscript.chats.list`,
 * on core-daemon where it hosts the chats), so a hidden chat, or another entry's,
 * takes none. Every write that lands tells the owner's windows.
 *
 * Room mode (CAN-10563): a viewer whose hello didn't ask for it never sees
 * `byOwner`, so its strict schema reads the owner's room messages as
 * ordinary ones; and a viewer is in a chat (`viewer.here`) only when the
 * share shows it that chat.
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
  /** A viewer's `viewer.here` in core-daemon; returns the close function. */
  readonly here?: (
    viewer: LiveShareViewerIdentity,
    chatId: string,
    onItem: (item: LiveShareViewerHereItem) => void,
    onEnd: (failure: { code?: string } | null) => void,
  ) => Promise<() => void>;
  /** Who is in which chat changed: the owner's windows read it again. */
  readonly presenceChanged?: () => void;
}

/** What a viewer's session asked for in its hello. */
export interface LiveShareViewerSessionFeatures {
  /** Room mode (CAN-10563): it reads `byOwner` and opens `viewer.here`. */
  readonly room: boolean;
  /** The entry's context row on layout frames (CAN-10739). */
  readonly context: boolean;
}

/** A session that asked for nothing beyond the original hello. */
export const LIVE_SHARE_EARLIER_VIEWER: LiveShareViewerSessionFeatures = {
  room: false,
  context: false,
};

/**
 * A comment, a list of them or an event, as this session may read it: for
 * a viewer that didn't ask for room mode, without `byOwner`, which its
 * strict schema would refuse.
 */
export function forLiveShareViewerSession(
  value: unknown,
  features: LiveShareViewerSessionFeatures,
): unknown {
  if (features.room) return value;
  return withoutByOwner(value);
}

function withoutByOwner(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutByOwner);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'byOwner')
      .map(([key, entry]) => [key, withoutByOwner(entry)]),
  );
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
  features: LiveShareViewerSessionFeatures = LIVE_SHARE_EARLIER_VIEWER,
): Promise<unknown> {
  return forLiveShareViewerSession(
    await forwardCall(ports, viewer, operation, params),
    features,
  );
}

async function forwardCall(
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
  features: LiveShareViewerSessionFeatures = LIVE_SHARE_EARLIER_VIEWER,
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
        onItem(forLiveShareViewerSession(item, features));
      } catch {
        // The stream reports its own failure; this chain keeps going.
      }
    });
  };
}

/** How often an open `viewer.here` checks its chat is still shared. */
const HERE_RECHECK_MS = 15_000;
/** A second read after a presence change, once core-daemon has applied it. */
const HERE_SETTLE_MS = 1_000;

/**
 * A viewer's `viewer.here` (CAN-10563), opened only for a chat the share
 * shows them; any other chat is refused before core-daemon is called, and a
 * chat the owner hides while it's open ends it within 15 seconds. Opening
 * and closing it each tell the owner's windows who is here now: once at
 * once, and again a second later, so a read that raced core-daemon's change
 * is corrected.
 */
export async function openLiveShareViewerHere(
  ports: LiveShareCommentForwardingPorts,
  viewer: LiveShareViewerIdentity,
  params: Record<string, unknown>,
  onItem: (item: unknown) => void,
  onEnd: (failure: { code?: string } | null) => void,
): Promise<() => void> {
  const chatId = text(params, 'chatId');
  await assertSharedChat(ports, viewer, chatId);
  if (!ports.here)
    throw new CanopyOperationError({
      kind: 'unavailable',
      code: LIVE_SHARE_COMMENT_ERROR_CODES.storeUnavailable,
      message: "Who's here can't be read right now.",
      retry: { kind: 'same_request', delayMs: 5_000 },
    });
  const changed = (): void => {
    ports.presenceChanged?.();
    const settle = setTimeout(() => ports.presenceChanged?.(), HERE_SETTLE_MS);
    settle.unref?.();
  };
  let open = true;
  let recheck: ReturnType<typeof setInterval> | null = null;
  let closeStream: () => void = () => undefined;
  const finish = (): void => {
    if (!open) return;
    open = false;
    if (recheck !== null) clearInterval(recheck);
    closeStream();
    changed();
  };
  closeStream = await ports.here(viewer, chatId, onItem, (failure) => {
    finish();
    onEnd(failure);
  });
  if (!open) return (): void => undefined;
  changed();
  let checking = false;
  recheck = setInterval(() => {
    // One check at a time: a slow read skips the next tick.
    if (checking) return;
    checking = true;
    // A list that can't be read ends the stream as failed, as comment
    // events do: the viewer's session reconnects and opens it again.
    void ports
      .sharedChatIds(viewer)
      .then(
        (shared) => {
          if (shared.has(chatId) || !open) return;
          finish();
          onEnd(null);
        },
        () => {
          if (!open) return;
          finish();
          onEnd({ code: LIVE_SHARE_COMMENT_ERROR_CODES.storeUnavailable });
        },
      )
      .finally(() => {
        checking = false;
      });
  }, HERE_RECHECK_MS);
  recheck.unref?.();
  return finish;
}
