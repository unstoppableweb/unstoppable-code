import {
  runAgentHostRead,
  type AgentHostReadAttempt,
  type CanopyClientStreamFrame,
} from '@canopy/core-client';
import type {
  CanopyHandlerContext,
  CanopyStreamSink,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  selectAgentHostRoute,
  type AgentHostRoute,
} from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  IPC_CHANNELS,
  type ChatQueueUpdatedEvent,
  type ChatStateChangedEvent,
} from '@canopy/desktop-shared/types';
import { BrowserWindow } from 'electron';
import type {
  CanopyStreamCursor,
  CanopyStreamEnd,
  CanopyStreamItem,
  CanopyStreamParams,
} from '@canopy/protocol/canopy-core';
import {
  isOutboundMessageBlocked,
  recordWebContentsSend,
  runRendererDeliveryBarriers,
} from '../lib/web-contents-send';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { readDaemonChatQueueSnapshot } from './daemon-chat-live-turns-route';
import { staleCoworkChatQueue } from '../services/cowork-chat-queue-stale';
import { refuseUnservedChatReader } from './daemon-routable-caller';
import { daemonLegacyChatEvent } from './daemon-chat-view';
import {
  createChatRetryBannerRelay,
  type ChatRetryBannerEvent,
} from './daemon-chat-retry-banner';
import {
  chatHostPlatform,
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';

/*
 * CAN-9199 S26: `core.chat.events` follows the agent host route. Under
 * `in_process`, which production compiles to, main's ChatStateService and
 * replay log answer as before. Under `daemon` the stream opens on the
 * daemon's chat host over main's own daemon session and nowhere else: main
 * holds no chat store then, so a daemon that was never reached ends the open
 * typed instead of falling back, and a reached daemon's refusal stays typed.
 * The daemon's cursors are kept (`emitAt`), so a cursor from the daemon's
 * `core.chat.snapshot.get` resumes here. Main's workflow scope filter
 * (`withVisibleWorkflowChatEvents`) still runs around it, and main's legacy
 * chat push still captures each batch; it gets the portable batch the daemon
 * sent, with host paths, hidden content and queued bodies left out.
 *
 * CAN-9199 read admission: only main's windows, relay surfaces, read-only
 * features, legacy chat push and initiated presentation open the stream on
 * the daemon; any other caller is refused before the daemon is called.
 */

type ChatEventsItem = CanopyStreamItem<'core.chat.events'>;
type ChatEventsEnd = CanopyStreamEnd<'core.chat.events'>;
type ChatEventsParams = CanopyStreamParams<'core.chat.events'>;
type ChatEventsFrame = CanopyClientStreamFrame<ChatEventsItem, ChatEventsEnd>;

/** Platforms whose chat events follow the agent host route; win32 included (CAN-5771 D19). */
export const DAEMON_CHAT_EVENTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** The daemon's side of a routed stream; tests inject one. */
export interface DaemonChatEventsSession {
  open(
    params: ChatEventsParams,
    options: {
      readonly signal: AbortSignal;
      readonly onFrame: (frame: ChatEventsFrame) => void;
    },
    attempt: AgentHostReadAttempt,
  ): Promise<{ close(): void }>;
}

/** Runs before a batch is emitted; the result takes its assigned cursor. */
export type ChatEventCapture = (
  event: ChatStateChangedEvent,
) => ((cursor: CanopyStreamCursor | null) => void) | void;

export interface ChatEventsRoute {
  /** Whether this open goes to the daemon. */
  selected(): boolean;
  /** Opens the stream on the daemon, forwarding its frames to `sink`. */
  open(
    params: ChatEventsParams,
    context: CanopyHandlerContext,
    sink: CanopyStreamSink<ChatEventsItem>,
    capture: ChatEventCapture,
  ): Promise<() => void>;
}

export interface ChatEventsRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly daemon?: DaemonChatEventsSession;
  /** CAN-9199 CQ-2a: the queue push's daemon read and window send; tests inject one. */
  readonly queueRefresh?: ChatQueueRefreshOptions;
  /** CAN-9908: the retry banner push's window send; tests inject one. */
  readonly retryBanner?: (event: ChatRetryBannerEvent) => void;
}

type QueueScope = { readonly projectId: string; readonly worktreeId: string };

/** CAN-9199 CQ-2a: where the queue push reads and whom it tells. */
export interface ChatQueueRefreshOptions {
  readonly read: (
    scope: QueueScope,
  ) => Promise<readonly ChatQueueUpdatedEvent[] | null>;
  readonly send: (event: ChatQueueUpdatedEvent) => void;
  /** A batch changed this scope's queue, before it is read (CAN-9939). */
  readonly changed?: (scope: QueueScope) => void;
  readonly delayMs?: number;
}

/** The client main's legacy chat push opens `core.chat.events` as. */
const LEGACY_CHAT_PUSH_CLIENT = 'electron-main-chat-push';

/**
 * CAN-9199 CQ-2a: the daemon queue push carries this computer's host paths
 * (attachments, file references), so it is local-only: it goes to this
 * computer's own windows, never a Remote Control bridge, and through the
 * outbound gate, delivery barriers and send counter but not the send
 * observers Remote Control mirrors a window's pushes from (Ruling 17:46 Q2).
 */
export function deliverLocalChatQueueUpdate(
  windows: readonly Pick<BrowserWindow, 'isDestroyed' | 'webContents'>[],
  event: ChatQueueUpdatedEvent,
  isBridge: (contents: { id: number }) => boolean = isRemoteBridgeSender,
): void {
  const channel = IPC_CHANNELS.chatQueueUpdated;
  if (isOutboundMessageBlocked(channel, [event])) return;
  for (const window of windows) {
    if (window.isDestroyed()) continue;
    const { webContents } = window;
    if (webContents.isDestroyed() || isBridge(webContents)) continue;
    runRendererDeliveryBarriers(webContents, channel);
    try {
      webContents.send(channel, event);
    } catch {
      // A closing window misses one push; it pulls the queue when it opens.
      continue;
    }
    recordWebContentsSend(webContents, channel, [event]);
  }
}

/** Production: this computer's queue snapshot (host paths, as in process). */
const electronQueueRefresh: ChatQueueRefreshOptions = {
  read: (scope) => readDaemonChatQueueSnapshot(scope),
  send: (event) => {
    deliverLocalChatQueueUpdate(BrowserWindow.getAllWindows(), event);
  },
  changed: (scope) => {
    staleCoworkChatQueue(scope.projectId);
  },
};

/**
 * CAN-9199 CQ-2a: under the daemon route main holds no queue, so its
 * `chatQueueUpdated` push is rebuilt from the daemon. A batch that patches a
 * chat runtime (every durable queue change commits one) schedules one
 * debounced, single-flight `core.chat.queue.snapshot.get` of its scope; each
 * snapshot goes to the windows, and a touched chat the snapshot leaves out
 * goes as an empty queue. Nothing is kept once sent. A failed read pushes
 * nothing; windows still pull `chat:queue-get-snapshot`.
 */
export function createChatQueueRefresh(
  options: ChatQueueRefreshOptions,
): (event: ChatStateChangedEvent) => void {
  const scopes = new Map<
    string,
    {
      scope: QueueScope;
      chats: Set<string>;
      timer?: ReturnType<typeof setTimeout>;
      running?: boolean;
    }
  >();
  const schedule = (key: string): void => {
    const entry = scopes.get(key);
    if (!entry || entry.timer || entry.running) return;
    entry.timer = setTimeout(() => void run(key), options.delayMs ?? 50);
    entry.timer.unref?.();
  };
  const run = async (key: string): Promise<void> => {
    const entry = scopes.get(key);
    if (!entry) return;
    entry.timer = undefined;
    entry.running = true;
    const chats = entry.chats;
    entry.chats = new Set();
    let failed = false;
    let newerDuringFailure = false;
    try {
      // Null: the route left the daemon, so there is no daemon queue to tell.
      const snapshots = (await options.read(entry.scope)) ?? null;
      if (snapshots === null) chats.clear();
      for (const snapshot of snapshots ?? []) {
        chats.delete(snapshot.chatId);
        options.send(snapshot);
      }
      for (const chatId of chats)
        options.send({ ...entry.scope, chatId, queue: [] });
    } catch {
      // Nothing pushed. The failed read's chats go back ahead of any that
      // arrived meanwhile, keeping their order. Batches that arrived during
      // the read get one follow-up; with nothing newer the chats wait for the
      // scope's next change (no retry loop), and windows still pull.
      failed = true;
      const newer = entry.chats;
      newerDuringFailure = newer.size > 0;
      entry.chats = new Set([...chats, ...newer]);
    } finally {
      entry.running = false;
      if (!failed || newerDuringFailure) {
        if (entry.chats.size > 0) schedule(key);
        else scopes.delete(key);
      }
    }
  };
  return (event): void => {
    const chatIds = event.changes.flatMap((change) =>
      change.type === 'runtime.patched' ? [change.chatId] : [],
    );
    if (chatIds.length === 0) return;
    const scope = { projectId: event.projectId, worktreeId: event.worktreeId };
    options.changed?.(scope);
    const key = JSON.stringify([scope.projectId, scope.worktreeId]);
    const entry = scopes.get(key) ?? { scope, chats: new Set<string>() };
    for (const chatId of chatIds) entry.chats.add(chatId);
    scopes.set(key, entry);
    schedule(key);
  };
}

/** Electron main's chat events on its own daemon session. */
export const electronDaemonChatEvents: DaemonChatEventsSession = {
  open: async (params, options, attempt) => {
    const client = await openDaemonChatSession('electron-main:chat-events', [
      'core.chat.read',
    ]);
    attempt.markReached();
    return client.openStream('core.chat.events', params, options);
  },
};

/** Every change a legacy `ChatStateChangedEvent` carries; exhaustive by type. */
const LEGACY_CHANGE_TYPES: Readonly<
  Record<ChatStateChangedEvent['changes'][number]['type'], true>
> = {
  'archive.read_state_changed': true,
  'archive.removed': true,
  'archive.upserted': true,
  'chat.initiated': true,
  'delegation.card_state_updated': true,
  'message.removed': true,
  'messages.omitted': true,
  'messages.replaced': true,
  'message.upserted': true,
  'pending_question.removed': true,
  'pending_question.upserted': true,
  'runtime.patched': true,
  'tab.active_changed': true,
  'tab.metadata_patched': true,
  'tab.order_changed': true,
  'tab.removed': true,
  'tab.upserted': true,
  'transcript.updated': true,
};

const isLegacyChangeType = (
  type: unknown,
): type is keyof typeof LEGACY_CHANGE_TYPES =>
  typeof type === 'string' &&
  Object.prototype.hasOwnProperty.call(LEGACY_CHANGE_TYPES, type);

/**
 * Whether a daemon batch reads as the legacy push's event: the committed
 * envelope, and only change types the legacy push applies. The daemon's
 * batch is the portable projection of that event (host-only fields left
 * out), the documented limit of the legacy push under the daemon route.
 */
export function isLegacyChatEvent(
  item: ChatEventsItem,
): item is ChatEventsItem & ChatStateChangedEvent {
  return (
    item.schemaVersion === 1 &&
    item.eventId.length > 0 &&
    item.projectId.length > 0 &&
    item.worktreeId.length > 0 &&
    Number.isSafeInteger(item.baseRevision) &&
    Number.isSafeInteger(item.revision) &&
    item.revision > item.baseRevision &&
    item.changes.length > 0 &&
    item.changes.every((change) => isLegacyChangeType(change.type))
  );
}

const UNREADABLE_BATCH = {
  kind: 'internal' as const,
  message: 'The daemon sent a chat batch this app cannot read.',
  retry: { kind: 'never' as const },
};

/** The chat events route over the agent host route and the platform map. */
export function createChatEventsRoute(
  options: ChatEventsRouteOptions = {},
): ChatEventsRoute {
  const route = options.route ?? ((): AgentHostRoute => selectAgentHostRoute());
  const platform = options.platform ?? chatHostPlatform;
  const daemon = options.daemon ?? electronDaemonChatEvents;
  const refreshQueues = createChatQueueRefresh(
    options.queueRefresh ?? electronQueueRefresh,
  );
  const relayRetryBanners = createChatRetryBannerRelay(options.retryBanner);
  return {
    selected: (): boolean => {
      if (route() !== 'daemon') return false;
      const os = platform();
      return os !== null && DAEMON_CHAT_EVENTS_PLATFORMS[os];
    },
    open: async (params, context, sink, capture): Promise<() => void> => {
      refuseUnservedChatReader('core.chat.events', context.caller);
      let ended = false;
      // CAN-9199 CQ-2a: only main's own legacy push drives the queue push,
      // so a window's direct stream never adds reads.
      const pushesQueues =
        context.caller.clientInstanceId === LEGACY_CHAT_PUSH_CLIENT;
      const onFrame = (frame: ChatEventsFrame): void => {
        if (ended) return;
        if (frame.kind === 'end') {
          ended = true;
          // At the daemon's cursor, so a resume from the end reaches it.
          sink.endAt(frame.cursor, frame.outcome, frame.error ?? undefined);
          return;
        }
        const { item } = frame;
        if (!isLegacyChatEvent(item)) {
          // Schema-valid items always pass; fail closed if one ever does not.
          ended = true;
          sink.end('error', UNREADABLE_BATCH);
          handle?.close();
          return;
        }
        let legacy: ChatStateChangedEvent;
        try {
          legacy = daemonLegacyChatEvent(item);
        } catch {
          ended = true;
          sink.end('error', UNREADABLE_BATCH);
          handle?.close();
          return;
        }
        const settle = capture(legacy);
        if (pushesQueues) {
          refreshQueues(legacy);
          relayRetryBanners(legacy);
        }
        // Null is not an end: main's workflow filter skips a hidden batch
        // without ending the stream. A real end runs the cleanup below.
        // Direct subscribers have no legacy capture but still receive each item.
        const cursor = sink.emitAt(frame.cursor, item);
        settle?.(cursor);
      };
      let handle: { close(): void } | undefined;
      try {
        handle = await runAgentHostRead({
          operation: 'core.chat.events',
          daemon: (attempt) =>
            daemon.open(params, { signal: context.signal, onFrame }, attempt),
        });
      } catch (error) {
        throw typedChatDaemonError(error);
      }
      if (ended) handle.close();
      return (): void => {
        ended = true;
        handle?.close();
      };
    },
  };
}
