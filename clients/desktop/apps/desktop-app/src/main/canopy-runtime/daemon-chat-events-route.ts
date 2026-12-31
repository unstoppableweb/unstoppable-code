import {
  runAgentHostRead,
  toCanopyClientError,
  type AgentHostReadAttempt,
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
import type { ChatStateChangedEvent } from '@canopy/desktop-shared/types';
import type {
  CanopyErrorPayload,
  CanopyStreamCursor,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  noteDaemonChatChange,
  noteDaemonChatConnected,
} from './daemon-chat-activity';
import { refuseUnservedChatReader } from './daemon-routable-caller';
import { daemonTakeovers, type DaemonTakeovers } from './daemon-takeovers';
import { followDaemonChatCosts } from './daemon-chat-cost-updates';
import {
  withPushedFilePaths,
  type DataRootSpellings,
} from './daemon-chat-pushed-file-paths';
import { daemonLegacyChatEvent } from './daemon-chat-view';
import { createTurnRecordRelay } from './daemon-chat-turn-records-route';
import {
  daemonChatCommitFeed,
  type DaemonChatCommitFeed,
} from './daemon-chat-commits';
import {
  createChatRetryBannerRelay,
  type ChatRetryBannerEvent,
} from './daemon-chat-retry-banner';
import { relayUsageLimitNotices } from './daemon-usage-limit-notice';
import { readHostedTurnSettings } from './daemon-chat-hosted-turn-settings';
import { stalePlanSummariesOnChatEvent } from './daemon-chat-plan-review-list';
import {
  notePlanReviewsPushed,
  openPlanReviewPush,
} from './daemon-chat-plan-push';
import {
  notePushedSettings,
  readPushedSettings,
} from './daemon-chat-window-plugins';
import {
  framesInOrder,
  openLiveAttachments,
  type LiveAttachmentsOptions,
} from './daemon-chat-live-attachments';
import { unwiredStoredAttachments } from './daemon-chat-stored-attachments';
import {
  chatHostPlatform,
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';
import {
  pauseBeforeReopen,
  reopenDelayMs,
  untilAnyAborted,
  type OnReconnected,
} from './chat-events-reopen';
import { isLegacyChatEvent, type ChatEventsItem } from './legacy-chat-events';
import {
  createSharedChatEvents,
  sharesAllChatEvents,
  type ChatEventsFrame,
  type ChatEventsParams,
  type OpenChatEvents,
} from './shared-daemon-chat-events';
import {
  createChatQueueRefresh,
  electronQueueRefresh,
  sendLocalTurnRecord,
  type ChatQueueRefreshOptions,
} from './window-chat-queue-push';
import {
  catchUpWindowChats,
  type CatchUpWindowChats,
} from './window-chat-catch-up';

export const DAEMON_CHAT_EVENTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export interface ChatEventsConnection {
  readonly signal: AbortSignal;
  replace(): void;
}

export interface DaemonChatEventsSession {
  open(
    params: ChatEventsParams,
    options: {
      readonly signal: AbortSignal;
      readonly onFrame: (frame: ChatEventsFrame) => void;
      readonly onConnection?: (connection: ChatEventsConnection) => void;
    },
    attempt: AgentHostReadAttempt,
  ): Promise<{ close(): void }>;
  readonly onReconnected?: OnReconnected;
  readonly takeovers?: DaemonTakeovers;
}

export type ChatEventCapture = (
  event: ChatStateChangedEvent,
) => ((cursor: CanopyStreamCursor | null) => void) | void;

export interface ChatEventsRoute {
  selected(): boolean;
  waitToReopen(signal: AbortSignal, attempt: number): Promise<void>;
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
  readonly queueRefresh?: ChatQueueRefreshOptions;
  readonly storedSettings?: typeof readHostedTurnSettings;
  readonly settingsWaitMs?: number;
  readonly retryBanner?: (event: ChatRetryBannerEvent) => void;
  readonly turnRecords?: (event: ChatStateChangedEvent) => void;
  readonly commits?: DaemonChatCommitFeed;
  readonly liveAttachments?: LiveAttachmentsOptions;
  readonly dataRoots?: () => Promise<DataRootSpellings>;
  readonly catchUpWindows?: CatchUpWindowChats;
}

export { isLegacyChatEvent } from './legacy-chat-events';
export {
  createChatQueueRefresh,
  deliverLocalChatQueueUpdate,
  deliverLocalTurnRecord,
  type ChatQueueRefreshOptions,
} from './window-chat-queue-push';

const LEGACY_CHAT_PUSH_CLIENT = 'electron-main-chat-push';

const CHAT_EVENTS_CLIENT = 'electron-main:chat-events';

let everyChatConnection = new AbortController();

export const electronDaemonChatEvents: DaemonChatEventsSession = {
  open: async (params, { signal, onFrame, onConnection }, attempt) => {
    const lifetime = everyChatConnection;
    const client = await (params.scope === 'all'
      ? openDaemonChatSession(
          CHAT_EVENTS_CLIENT,
          ['core.chat.read', 'core.chat.events.all'],
          lifetime.signal,
        )
      : openDaemonChatSession(CHAT_EVENTS_CLIENT, ['core.chat.read']));
    attempt.markReached();
    onConnection?.({
      signal: client.signal,
      replace: () => {
        if (everyChatConnection === lifetime)
          everyChatConnection = new AbortController();
        lifetime.abort();
      },
    });
    return client.openStream('core.chat.events', params, { signal, onFrame });
  },
  onReconnected: async (listener) =>
    (await import('./electron-daemon-access')).onElectronDaemonLeaseActive(
      listener,
    ),
  takeovers: daemonTakeovers,
};

const isRefusedOnConnection = (error: CanopyErrorPayload | null): boolean =>
  error?.kind === 'permission_denied' && error.retry.kind === 'never';

const UNREADABLE_BATCH = {
  kind: 'internal' as const,
  message: 'The daemon sent a chat batch this app cannot read.',
  retry: { kind: 'never' as const },
};

const MAIN_ONLY_FILE_FIELDS = ['filePath', 'fileDiffContext'] as const;

function withoutFileFields<Value extends object>(value: Value): Value {
  const portable = { ...value };
  for (const field of MAIN_ONLY_FILE_FIELDS)
    Reflect.deleteProperty(portable, field);
  return portable;
}

function withoutFileTabFields(item: ChatEventsItem): ChatEventsItem {
  return {
    ...item,
    changes: item.changes.map((change) => {
      if (change.type === 'tab.upserted')
        return { ...change, tab: withoutFileFields(change.tab) };
      if (change.type === 'tab.metadata_patched')
        return { ...change, patch: withoutFileFields(change.patch) };
      return change;
    }),
  };
}

function readableEvent(
  item: ChatEventsItem,
): ChatStateChangedEvent | undefined {
  if (!isLegacyChatEvent(item)) return undefined;
  try {
    return daemonLegacyChatEvent(item);
  } catch {
    return undefined;
  }
}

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
  const readStored =
    options.storedSettings ??
    (options.daemon ? undefined : readHostedTurnSettings);
  const relayTurnRecords =
    options.turnRecords ?? createTurnRecordRelay(sendLocalTurnRecord);
  const commitFeed = options.commits ?? daemonChatCommitFeed;
  const { dataRoots } = options;
  const catchUpWindows =
    options.catchUpWindows ?? (options.daemon ? undefined : catchUpWindowChats);
  const { takeovers } = daemon;
  let takeoversAnswered = takeovers?.count() ?? 0;
  let windowsAreBehind = false;
  let refusedOn: ChatEventsConnection | undefined;
  let lastAsk: { reached: boolean; answeredAt?: number } | undefined;
  const openOwn: OpenChatEvents = async (params, { signal, onFrame }) => {
    let connection: ChatEventsConnection | undefined;
    const ask: NonNullable<typeof lastAsk> = { reached: false };
    if (params.scope === 'all') lastAsk = ask;
    const noteEnd = (error: CanopyErrorPayload | null): void => {
      if (params.scope !== 'all' || !isRefusedOnConnection(error)) return;
      refusedOn = connection;
      windowsAreBehind = true;
      ask.answeredAt = performance.now();
    };
    try {
      const stream = await runAgentHostRead({
        operation: 'core.chat.events',
        daemon: (attempt) =>
          daemon.open(
            params,
            {
              signal,
              onFrame: (frame) => {
                if (frame.kind === 'end') noteEnd(frame.error);
                onFrame(frame);
              },
              onConnection: (opened) => {
                connection = opened;
                ask.reached = !opened.signal.aborted;
              },
            },
            attempt,
          ),
      });
      ask.answeredAt ??= performance.now();
      return stream;
    } catch (error) {
      noteEnd(toCanopyClientError(error).payload);
      throw error;
    }
  };
  const openShared = createSharedChatEvents(openOwn);
  const selected = (): boolean => {
    if (route() !== 'daemon') return false;
    const os = platform();
    return os !== null && DAEMON_CHAT_EVENTS_PLATFORMS[os];
  };
  const replaceAfterTakeover = (): void => {
    const count = takeovers?.count() ?? 0;
    if (!refusedOn || refusedOn.signal.aborted || count === takeoversAnswered)
      return;
    takeoversAnswered = count;
    refusedOn.replace();
  };
  const untilConnectionReplaced = async (
    signal: AbortSignal,
    refused: ChatEventsConnection,
  ): Promise<void> => {
    const stopListening = takeovers?.onTakeover(replaceAfterTakeover);
    try {
      replaceAfterTakeover();
      await untilAnyAborted([signal, refused.signal]);
    } finally {
      stopListening?.();
    }
  };
  const catchUpAfterRefusal = async (): Promise<void> => {
    if (!windowsAreBehind || !catchUpWindows) return;
    windowsAreBehind = false;
    try {
      await catchUpWindows(refreshQueues.ofChats);
    } catch (error) {
      windowsAreBehind = true;
      logMainProcessWarn(
        'Chats on screen could not all catch up after a takeover',
        { error },
      );
    }
  };
  return {
    selected,
    waitToReopen: async (signal, attempt): Promise<void> => {
      if (refusedOn) await untilConnectionReplaced(signal, refusedOn);
      const answeredAt = lastAsk?.answeredAt;
      const servedMs =
        answeredAt === undefined ? 0 : performance.now() - answeredAt;
      await pauseBeforeReopen(
        signal,
        reopenDelayMs(attempt, servedMs),
        selected() && !lastAsk?.reached ? daemon.onReconnected : undefined,
      );
    },
    open: async (params, context, sink, capture): Promise<() => void> => {
      refuseUnservedChatReader('core.chat.events', context.caller);
      let ended = false;
      const pushesQueues =
        context.caller.clientInstanceId === LEGACY_CHAT_PUSH_CLIENT;
      const costs =
        pushesQueues && !isChatStateConstructionAdmitted()
          ? followDaemonChatCosts()
          : undefined;
      const endStream = (): void => {
        ended = true;
        if (pushesQueues) commitFeed.lost();
        costs?.closed();
      };
      const files = pushesQueues
        ? openLiveAttachments(
            options.liveAttachments ??
              (options.daemon ? { read: unwiredStoredAttachments } : {}),
          )
        : undefined;
      const inOrder = framesInOrder();
      const pass = (
        frame: ChatEventsFrame,
        event?: ChatStateChangedEvent,
        settings?: Awaited<ReturnType<typeof readPushedSettings>>,
      ): void => {
        if (ended) return;
        if (frame.kind === 'end') {
          endStream();
          sink.endAt(frame.cursor, frame.outcome, frame.error ?? undefined);
          return;
        }
        if (!event) {
          endStream();
          sink.end('error', UNREADABLE_BATCH);
          handle?.close();
          return;
        }
        const { item } = frame;
        const legacy = event;
        if (settings) notePushedSettings(legacy, settings);
        const settle = capture(legacy);
        costs?.event(legacy);
        if (pushesQueues) {
          relayUsageLimitNotices(legacy);
          refreshQueues.afterEvent(legacy);
          relayRetryBanners(legacy);
          stalePlanSummariesOnChatEvent(legacy);
          noteDaemonChatChange({
            projectId: legacy.projectId,
            worktreeId: legacy.worktreeId,
          });
          relayTurnRecords(legacy);
          commitFeed.commit(legacy);
        }
        const cursor = sink.emitAt(frame.cursor, withoutFileTabFields(item));
        settle?.(cursor);
        if (settings) notePlanReviewsPushed(legacy, settings);
      };
      const onFrame = (frame: ChatEventsFrame): void => {
        if (ended) return;
        const event =
          frame.kind === 'item' ? readableEvent(frame.item) : undefined;
        const reading =
          pushesQueues && readStored && event
            ? readPushedSettings(event, readStored, options.settingsWaitMs)
            : null;
        let settings: Awaited<typeof reading> | undefined;
        const readingSettings = reading?.then((answer): void => {
          settings = answer;
        });
        let shown = event;
        const spelling =
          pushesQueues && dataRoots && event
            ? withPushedFilePaths(event, dataRoots)
            : undefined;
        const spellingPaths = spelling?.then((answer): void => {
          shown = answer;
        });
        const reads = [
          event && files?.read(event),
          readingSettings,
          spellingPaths,
        ].filter((read) => read !== undefined);
        const wait =
          reads.length > 1
            ? Promise.all(reads).then(() => undefined)
            : reads[0];
        inOrder(wait, () => {
          try {
            pass(frame, shown, settings ?? undefined);
          } catch {
            if (ended) return;
            endStream();
            sink.end('error', UNREADABLE_BATCH);
            handle?.close();
          }
        });
      };
      let handle: { close(): void } | undefined;
      try {
        const openEvents = sharesAllChatEvents(
          params,
          context.caller.clientInstanceId,
        )
          ? openShared
          : openOwn;
        handle = await openEvents(params, { signal: context.signal, onFrame });
      } catch (error) {
        files?.close();
        throw typedChatDaemonError(error);
      }
      if (ended) handle.close();
      else if (pushesQueues) {
        noteDaemonChatConnected();
        commitFeed.opened();
        costs?.attached();
        void catchUpAfterRefusal();
      }
      const closePlanPush = pushesQueues ? openPlanReviewPush() : undefined;
      if (ended) closePlanPush?.();
      return (): void => {
        if (!ended) endStream();
        files?.close();
        handle?.close();
        closePlanPush?.();
      };
    },
  };
}
