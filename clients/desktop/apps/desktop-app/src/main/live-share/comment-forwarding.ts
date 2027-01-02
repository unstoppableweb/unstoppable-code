import {
  LIVE_SHARE_COMMENT_ERROR_CODES,
  type LiveShareViewerHereItem,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { LiveShareViewerCommentCall } from '../canopy-runtime/daemon-live-share-comment-route';

export type LiveShareViewerCommentOperation =
  LiveShareViewerCommentCall['operation'];

export interface LiveShareCommentForwardingPorts {
  readonly sharedChatIds: (
    viewer: LiveShareViewerIdentity,
  ) => Promise<ReadonlySet<string>>;
  readonly call: (
    viewer: LiveShareViewerIdentity,
    call: LiveShareViewerCommentCall,
  ) => Promise<unknown>;
  readonly changed: (chatId: string) => void;
  readonly here?: (
    viewer: LiveShareViewerIdentity,
    chatId: string,
    onItem: (item: LiveShareViewerHereItem) => void,
    onEnd: (failure: { code?: string } | null) => void,
  ) => Promise<() => void>;
  readonly presenceChanged?: () => void;
}

export interface LiveShareViewerSessionFeatures {
  readonly room: boolean;
  readonly context: boolean;
}

export const LIVE_SHARE_EARLIER_VIEWER: LiveShareViewerSessionFeatures = {
  room: false,
  context: false,
};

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

const SHARED_CHAT_IDS_TTL_MS = 2_000;
const SHARED_CHAT_IDS_TIMEOUT_MS = 5_000;

export function cachedSharedChatIds(
  read: (viewer: LiveShareViewerIdentity) => Promise<ReadonlySet<string>>,
): (viewer: LiveShareViewerIdentity) => Promise<ReadonlySet<string>> {
  const recent = new Map<
    string,
    { at: number; ids: Promise<ReadonlySet<string>> }
  >();
  return (viewer) => {
    const at = Date.now();
    for (const [key, entry] of recent)
      if (at - entry.at >= SHARED_CHAT_IDS_TTL_MS) recent.delete(key);
    const cached = recent.get(viewer.grantId);
    if (cached) return cached.ids;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ids = Promise.race([
      read(viewer),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('The shared chats took too long to list.')),
          SHARED_CHAT_IDS_TIMEOUT_MS,
        );
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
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
      try {
        onItem(forLiveShareViewerSession(item, features));
      } catch {}
    });
  };
}

const HERE_RECHECK_MS = 15_000;
const HERE_SETTLE_MS = 1_000;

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
    if (checking) return;
    checking = true;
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
