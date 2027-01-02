import { randomUUID } from 'node:crypto';
import { daemonEventTranscriptProjection } from './chat-host-transcript-projection';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type CanopyHandlerContext,
  type CanopyStreamSink,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  chatStateChangedEventFromCommit,
  projectPortableChatEvent,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import {
  CHAT_EVENT_WINDOW_MAX_BYTES,
  createChatEventResumeWindow,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-resume-window';
import {
  createChatEventReplayLog,
  type ChatEventReplayLimits,
  type ChatEventReplayLog,
  type ChatEventReplayScope,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-replay-log';
import type { ChatStateCommit } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import {
  withCoreChatEventUnreadTabFields,
  CORE_CHAT_EVENTS_INITIATED_REVISION,
  CORE_STREAM_DEFINITIONS,
  type CanopyErrorPayload,
  type CanopyStreamCursor,
  type CanopyStreamItem,
  type CanopyStreamParams,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  DAEMON_CHAT_AGENT_SEND_GRANT,
  daemonToArchivedChatSummary,
} from './chat-host-ports';
import { withoutDaemonQuestionFieldsInEvent } from './chat-host-question-waits';
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  mayOpenWorkflowScope,
  namesWorkflowScope,
} from './chat-host-workflow-scopes';

export const DAEMON_CHAT_EVENTS_OPERATIONS = ['core.chat.events'] as const;

export const DAEMON_CHAT_EVENTS_ALL_READ_GRANT = 'core.chat.events.all';

export const DAEMON_CHAT_EVENTS_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_CHAT_EVENTS_ALL_READ_GRANT, DAEMON_CHAT_AGENT_SEND_GRANT];

type ChatStateChangedEvent = ReturnType<typeof chatStateChangedEventFromCommit>;
type ChatEventsItem = CanopyStreamItem<'core.chat.events'>;
type ChatEventsParams = CanopyStreamParams<'core.chat.events'>;

type ItemOf = (event: ChatStateChangedEvent) => ChatEventsItem | null;

const ALL_LIVE_WINDOW = 128;
const ALL_MAX_CURSOR_ALIASES = 128;

const OPEN_SNAPSHOT_MESSAGE =
  'Read a chat snapshot before reopening the event stream.';
const LIVE_SNAPSHOT_MESSAGE =
  'The chat event stream lost its place. Read a chat snapshot.';

function snapshotRequired(message: string): CanopyErrorPayload {
  return {
    kind: 'failed_precondition',
    code: 'core.chat.snapshotRequired',
    message,
    retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
  };
}

function unservedRevision(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Daemon chats do not serve this revision.',
    details: { unsupported: ['revision'], reason: 'unserved' },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

const HOST_UNAVAILABLE: CanopyErrorPayload = {
  kind: 'unavailable',
  message: 'The daemon chat state host is not ready.',
  retry: { kind: 'never' },
};

export function isDaemonWorkflowChatScope(
  projectId: string,
  worktreeId: string,
): boolean {
  const folded = worktreeId.toLowerCase();
  return (
    projectId.toLowerCase() === PIPELINE_EDITOR_PROJECT_ID ||
    isWorkflowAssistantScopeId(worktreeId) ||
    isWorkflowAssistantScopeId(folded) ||
    isLegacyWorkflowArchiveScopeId(worktreeId) ||
    isLegacyWorkflowArchiveScopeId(folded)
  );
}

function withTurnRecordMarks(
  portable: object,
  event: ChatStateChangedEvent,
): object {
  const marked = new Set(
    event.changes.flatMap((change, index) =>
      (change.type === 'tab.metadata_patched' &&
        Object.prototype.hasOwnProperty.call(change.patch, 'turnDiffs')) ||
      (change.type === 'tab.upserted' &&
        Object.keys(change.tab.turnDiffs ?? {}).length > 0)
        ? [index]
        : [],
    ),
  );
  if (
    marked.size === 0 ||
    !('changes' in portable) ||
    !Array.isArray(portable.changes)
  )
    return portable;
  return {
    ...portable,
    changes: portable.changes.map((change: unknown, index) =>
      marked.has(index) && typeof change === 'object'
        ? { ...change, turnRecordsChanged: true }
        : change,
    ),
  };
}

export interface DaemonChatEvents {
  subscribe(listener: (event: ChatStateChangedEvent) => void): () => void;
  publish(commit: ChatStateCommit): void;
  beginSnapshot(
    scope: ChatEventReplayScope,
  ): ((revision: number) => CanopyStreamCursor) | undefined;
  close(): void;
  open(
    params: ChatEventsParams,
    context: CanopyHandlerContext,
    sink: CanopyStreamSink<ChatEventsItem>,
  ): Promise<() => void>;
}

export interface DaemonChatEventsOptions {
  readonly createId?: () => string;
  readonly limits?: Partial<ChatEventReplayLimits>;
  readonly onError?: (error: unknown, context: string) => void;
}

export function createDaemonChatEvents(
  options: DaemonChatEventsOptions = {},
): DaemonChatEvents {
  const createId = options.createId ?? randomUUID;
  const listeners = new Set<(event: ChatStateChangedEvent) => void>();
  const closers = new Set<() => void>();
  let closed = false;
  const source = {
    subscribe: (listener: (event: ChatStateChangedEvent) => void) => {
      listeners.add(listener);
      return (): void => void listeners.delete(listener);
    },
  };
  const replay: ChatEventReplayLog = createChatEventReplayLog(() => source, {
    ...(options.limits && { limits: options.limits }),
  });
  replay.attach();
  const history = createChatEventResumeWindow<
    ChatStateChangedEvent,
    CanopyStreamCursor
  >({
    maxBatches: ALL_LIVE_WINDOW,
    maxCursorAliases: ALL_MAX_CURSOR_ALIASES,
    maxBytes: CHAT_EVENT_WINDOW_MAX_BYTES,
  });
  let activeAll = 0;
  const newMemo = (): WeakMap<ChatStateChangedEvent, ChatEventsItem | null> =>
    new WeakMap();
  const memos = {
    portable: { standIn: newMemo(), initiated: newMemo() },
    withFileTabs: { standIn: newMemo(), initiated: newMemo() },
  };
  const readerItem = (
    event: ChatStateChangedEvent,
    initiated: boolean,
    fileTabs: boolean,
  ): ChatEventsItem | null => {
    const memo =
      memos[fileTabs ? 'withFileTabs' : 'portable'][
        initiated ? 'initiated' : 'standIn'
      ];
    const known = memo.get(event);
    if (known !== undefined) return known;
    const parsed = CORE_STREAM_DEFINITIONS['core.chat.events'].item.safeParse(
      withCoreChatEventUnreadTabFields(
        event,
        withTurnRecordMarks(
          projectPortableChatEvent(
            event,
            initiated,
            daemonEventTranscriptProjection,
            fileTabs,
          ),
          event,
        ),
      ),
    );
    const item = parsed.success ? parsed.data : null;
    if (!parsed.success)
      options.onError?.(parsed.error, 'chat-host:events-projection');
    memo.set(event, item);
    return item;
  };
  const track = (close: () => void): (() => void) => {
    closers.add(close);
    return (): void => void closers.delete(close);
  };

  const openScoped = (
    scope: ChatEventReplayScope,
    cursor: CanopyStreamCursor | null,
    itemOf: ItemOf,
    sink: CanopyStreamSink<ChatEventsItem>,
  ): (() => void) => {
    const resumed = replay.resume(scope, cursor);
    if (resumed.kind === 'snapshot_required') {
      sink.end('error', snapshotRequired(OPEN_SNAPSHOT_MESSAGE));
      return (): void => undefined;
    }
    const epoch = resumed.epoch;
    let position = cursor ? cursor.sequence : null;
    let ended = false;
    let unlisten = (): void => undefined;
    let untrack = (): void => undefined;
    const finish = (): void => {
      ended = true;
      unlisten();
      untrack();
    };
    const endLost = (): void => {
      if (ended) return;
      finish();
      sink.end('error', snapshotRequired(LIVE_SNAPSHOT_MESSAGE));
    };
    const deliver = (event: ChatStateChangedEvent): void => {
      if (ended) return;
      if (position !== null && event.revision <= position) return;
      if (position !== null && event.baseRevision > position) return endLost();
      const item = itemOf(event);
      if (!item) return endLost();
      position = event.revision;
      if (
        sink.emitAt({ daemonEpoch: epoch, sequence: event.revision }, item) ===
        null
      )
        finish();
    };
    let replaying = true;
    const pending: ChatStateChangedEvent[] = [];
    unlisten = replay.follow(scope, {
      event: (event, eventEpoch) => {
        if (eventEpoch !== epoch) endLost();
        else if (replaying) pending.push(event);
        else deliver(event);
      },
      reset: endLost,
    });
    untrack = track(() => {
      if (ended) return;
      finish();
      sink.end('error', HOST_UNAVAILABLE);
    });
    for (const event of resumed.events) deliver(event);
    for (let index = 0; index < pending.length; index += 1)
      deliver(pending[index]);
    replaying = false;
    return finish;
  };

  const openAll = (
    cursor: CanopyStreamCursor | null,
    itemOf: ItemOf,
    shows: (event: ChatEventReplayScope) => boolean,
    sink: CanopyStreamSink<ChatEventsItem>,
  ): (() => void) => {
    activeAll += 1;
    let ended = false;
    let replaying = true;
    const pending: ChatStateChangedEvent[] = [];
    let unsubscribe = (): void => undefined;
    let untrack = (): void => undefined;
    const finish = (): void => {
      if (ended) return;
      ended = true;
      unsubscribe();
      untrack();
      activeAll -= 1;
      if (activeAll === 0) history.clear();
    };
    const deliver = (event: ChatStateChangedEvent): void => {
      if (ended) return;
      if (!shows(event)) return;
      const item = itemOf(event);
      if (!item) return;
      const assigned = sink.emit(item, (assignedCursor) =>
        history.alias(event, assignedCursor, false),
      );
      if (assigned === null) finish();
    };
    unsubscribe = source.subscribe((event) => {
      if (!shows(event)) return;
      history.remember(event);
      if (replaying) pending.push(event);
      else deliver(event);
    });
    untrack = track(() => {
      if (ended) return;
      finish();
      sink.end('error', HOST_UNAVAILABLE);
    });
    if (cursor) {
      const later = history.after(
        (issued) =>
          issued.daemonEpoch === cursor.daemonEpoch &&
          issued.sequence === cursor.sequence,
      );
      if (later === null) {
        finish();
        sink.end('error', snapshotRequired(OPEN_SNAPSHOT_MESSAGE));
        return (): void => undefined;
      }
      for (const event of later) deliver(event);
    }
    for (let index = 0; index < pending.length; index += 1)
      deliver(pending[index]);
    pending.length = 0;
    replaying = false;
    return finish;
  };

  return {
    subscribe: source.subscribe,
    publish: (commit): void => {
      if (closed) return;
      let event: ChatStateChangedEvent;
      try {
        event = withoutDaemonQuestionFieldsInEvent(
          chatStateChangedEventFromCommit(
            commit,
            createId(),
            daemonToArchivedChatSummary,
          ),
        );
      } catch (error) {
        options.onError?.(error, 'chat-host:events-publish');
        return;
      }
      if (event.changes.length === 0)
        event.changes.push({ type: 'tab.order_changed', tabIds: [] });
      for (const listener of Array.from(listeners))
        try {
          listener(event);
        } catch (error) {
          options.onError?.(error, 'chat-host:events-listener');
        }
    },
    beginSnapshot: (scope) =>
      closed ? undefined : replay.beginSnapshot(scope),
    close: (): void => {
      if (closed) return;
      closed = true;
      for (const close of Array.from(closers)) close();
      closers.clear();
      replay.dispose();
      listeners.clear();
      history.clear();
    },
    open: (params, context, sink): Promise<() => void> => {
      if (
        (params.revision !== undefined &&
          params.revision !== CORE_CHAT_EVENTS_INITIATED_REVISION) ||
        (params.scope !== 'all' && params.scope.chatId !== undefined)
      )
        return Promise.reject(unservedRevision());
      if (closed)
        return Promise.reject(new CanopyOperationError(HOST_UNAVAILABLE));
      const initiated = params.revision === CORE_CHAT_EVENTS_INITIATED_REVISION;
      const fileTabs = isDesktopPeerCaller(context.caller);
      const itemOf: ItemOf = (event) => readerItem(event, initiated, fileTabs);
      const cursor = params.cursor ?? null;
      const shows = (scope: ChatEventReplayScope): boolean =>
        !namesWorkflowScope(scope) ||
        mayOpenWorkflowScope(scope, context.caller.grants);
      if (params.scope === 'all')
        return Promise.resolve(openAll(cursor, itemOf, shows, sink));
      if (!shows(params.scope))
        return Promise.reject(
          new CanopyOperationError({
            kind: 'permission_denied',
            message: 'Workflow assistant chats are not read here.',
            retry: { kind: 'never' },
          }),
        );
      return Promise.resolve(
        openScoped(
          {
            projectId: params.scope.projectId,
            worktreeId: params.scope.worktreeId,
          },
          cursor,
          itemOf,
          sink,
        ),
      );
    },
  };
}

export interface DaemonChatEventsModuleOptions {
  readonly getEvents: () => DaemonChatEvents | undefined;
}

export function createDaemonChatEventsModule(
  options: DaemonChatEventsModuleOptions,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.daemon.chat-events',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {},
      streams: {
        'core.chat.events': CORE_STREAM_DEFINITIONS['core.chat.events'],
      },
    },
    handlers: {
      queries: {},
      instructions: {},
      streams: {
        'core.chat.events': (params, context, sink) => {
          const events = options.getEvents();
          if (!events)
            return Promise.reject(new CanopyOperationError(HOST_UNAVAILABLE));
          return events.open(params, context, sink);
        },
      },
    },
  });
}
