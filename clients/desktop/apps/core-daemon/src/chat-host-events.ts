import { randomUUID } from 'node:crypto';
import { daemonEventTranscriptProjection } from './chat-host-transcript-projection';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type CanopyStreamSink,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  chatStateChangedEventFromCommit,
  projectPortableChatEvent,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import {
  createChatEventReplayLog,
  type ChatEventReplayLimits,
  type ChatEventReplayLog,
  type ChatEventReplayScope,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-replay-log';
import type { ChatStateCommit } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import {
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
import {
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';

/*
 * CAN-9199 S26: the daemon chat host's `core.chat.events`. Every commit the
 * host's ChatStateV2Repository publishes becomes the same
 * `ChatStateChangedEvent` Electron main's ChatStateService publishes
 * (`chatStateChangedEventFromCommit`), and goes out as the same portable item
 * (`projectPortableChatEvent`): no host paths, hidden content, queued bodies
 * or turn state. A scope's stream resumes through the shared replay log,
 * whose epochs `core.chat.snapshot.get` hands out as `eventsCursor`.
 *
 * Served: revision 1 and revision 4 (`chat.initiated`), scope
 * `{ projectId, worktreeId }`, and scope `all` for the launching desktop's
 * proven peer only (daemon.ts checks the marker). Workflow assistant scopes
 * are never streamed: their own scope is refused before this handler runs
 * and their events are left out of `all` (no daemon owner check before S9).
 * Refused as unserved: revisions 2, 3, 5 and 6 and a `chatId` (cloud chats).
 */

export const DAEMON_CHAT_EVENTS_OPERATIONS = ['core.chat.events'] as const;

/** The marker only the launching desktop's proven peer holds: scope `all`. */
export const DAEMON_CHAT_EVENTS_ALL_READ_GRANT = 'core.chat.events.all';

/**
 * Peer-only chat host grants the launching desktop's proven peer
 * (`peer && window === null`) receives whenever the chat host is composed
 * (never windows, the owner, the CLI or other peers):
 * - `core.chat.events.all` (CAN-9199 S26): scope `all` chat events;
 * - `core.chat.agentSend` (CAN-9909 SO-1): agent-sender facts on
 *   `core.chat.message.send` (composed unconditionally alongside
 *   `core.chat.events` in `chat-host.ts`).
 */
export const DAEMON_CHAT_EVENTS_PEER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_CHAT_EVENTS_ALL_READ_GRANT, DAEMON_CHAT_AGENT_SEND_GRANT];

/** The batch the shared builder makes; the daemon imports no transcript package. */
type ChatStateChangedEvent = ReturnType<typeof chatStateChangedEventFromCommit>;
type ChatEventsItem = CanopyStreamItem<'core.chat.events'>;
type ChatEventsParams = CanopyStreamParams<'core.chat.events'>;

/** Batches of every scope retained for a scope-`all` resume. */
const ALL_LIVE_WINDOW = 128;
/** Cursors one retained batch remembers across scope-`all` streams. */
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

/**
 * Whether a scope is a workflow assistant's, the same rule the daemon's
 * chat read scope guard refuses (daemon.ts `chatReadScopeRefusal`).
 */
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

/** The chat host's event publication: fed by the repository, read by the module. */
export interface DaemonChatEvents {
  /** The repository's `onCommit`; never throws into the repository. */
  publish(commit: ChatStateCommit): void;
  /**
   * `core.chat.snapshot.get`'s cursor: call before the read, then call the
   * result with the snapshot's revision.
   */
  beginSnapshot(
    scope: ChatEventReplayScope,
  ): ((revision: number) => CanopyStreamCursor) | undefined;
  /** Ends every open stream as unavailable and stops publishing. */
  close(): void;
  /** Opens the stream; the module's handler. */
  open(
    params: ChatEventsParams,
    context: CanopyHandlerContext,
    sink: CanopyStreamSink<ChatEventsItem>,
  ): Promise<() => void>;
}

export interface DaemonChatEventsOptions {
  /** Event ids; defaults to `randomUUID`. */
  readonly createId?: () => string;
  /** Replay retention; the shared log's defaults otherwise. */
  readonly limits?: Partial<ChatEventReplayLimits>;
  /** A listener's or projection's failure, reported once each. */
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
  // Retained batches of every scope with the cursors scope-`all` streams gave them.
  const history: Array<{
    cursors: CanopyStreamCursor[];
    event: ChatStateChangedEvent;
  }> = [];
  let activeAll = 0;
  const memos = {
    standIn: new WeakMap<ChatStateChangedEvent, ChatEventsItem | null>(),
    initiated: new WeakMap<ChatStateChangedEvent, ChatEventsItem | null>(),
  };
  const portableItem = (
    event: ChatStateChangedEvent,
    initiated: boolean,
  ): ChatEventsItem | null => {
    const memo = initiated ? memos.initiated : memos.standIn;
    const known = memo.get(event);
    if (known !== undefined) return known;
    const parsed = CORE_STREAM_DEFINITIONS['core.chat.events'].item.safeParse(
      projectPortableChatEvent(
        event,
        initiated,
        daemonEventTranscriptProjection,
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
    initiated: boolean,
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
      const item = portableItem(event, initiated);
      if (!item) return endLost();
      position = event.revision;
      if (
        sink.emitAt({ daemonEpoch: epoch, sequence: event.revision }, item) ===
        null
      )
        finish();
    };
    // Follow before replaying: a batch published meanwhile waits behind it.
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
    initiated: boolean,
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
      if (activeAll === 0) history.length = 0;
    };
    const remember = (event: ChatStateChangedEvent): void => {
      if (history.some((entry) => entry.event === event)) return;
      history.push({ cursors: [], event });
      if (history.length > ALL_LIVE_WINDOW) history.shift();
    };
    const deliver = (event: ChatStateChangedEvent): void => {
      if (ended) return;
      // Fail closed until S9: no workflow assistant scope leaves the daemon
      // (also refused before retention; kept here for replayed history).
      if (isDaemonWorkflowChatScope(event.projectId, event.worktreeId)) return;
      const item = portableItem(event, initiated);
      if (!item) return;
      const assigned = sink.emit(item, (assignedCursor) => {
        const entry = history.find((candidate) => candidate.event === event);
        if (!entry) return;
        entry.cursors.push(assignedCursor);
        if (entry.cursors.length > ALL_MAX_CURSOR_ALIASES)
          entry.cursors.shift();
      });
      if (assigned === null) finish();
    };
    unsubscribe = source.subscribe((event) => {
      // Left out before it is retained, so a burst of workflow batches
      // cannot push other scopes' batches out of the resume window.
      if (isDaemonWorkflowChatScope(event.projectId, event.worktreeId)) return;
      remember(event);
      if (replaying) pending.push(event);
      else deliver(event);
    });
    untrack = track(() => {
      if (ended) return;
      finish();
      sink.end('error', HOST_UNAVAILABLE);
    });
    if (cursor) {
      const index = history.findIndex((entry) =>
        entry.cursors.some(
          (issued) =>
            issued.daemonEpoch === cursor.daemonEpoch &&
            issued.sequence === cursor.sequence,
        ),
      );
      if (index < 0) {
        finish();
        sink.end('error', snapshotRequired(OPEN_SNAPSHOT_MESSAGE));
        return (): void => undefined;
      }
      for (const entry of history.slice(index + 1)) deliver(entry.event);
    }
    // Drained while still replaying, as a scope stream does: a batch
    // published from inside an emit queues behind the ones already pending.
    for (let index = 0; index < pending.length; index += 1)
      deliver(pending[index]);
    pending.length = 0;
    replaying = false;
    return finish;
  };

  return {
    publish: (commit): void => {
      if (closed) return;
      let event: ChatStateChangedEvent;
      try {
        event = chatStateChangedEventFromCommit(
          commit,
          createId(),
          daemonToArchivedChatSummary,
        );
      } catch (error) {
        options.onError?.(error, 'chat-host:events-publish');
        return;
      }
      for (const listener of Array.from(listeners))
        try {
          listener(event);
        } catch (error) {
          // One stream's failure must not reach the repository or the others.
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
      history.length = 0;
    },
    open: (params, _context, sink): Promise<() => void> => {
      if (
        (params.revision !== undefined &&
          params.revision !== CORE_CHAT_EVENTS_INITIATED_REVISION) ||
        (params.scope !== 'all' && params.scope.chatId !== undefined)
      )
        return Promise.reject(unservedRevision());
      if (closed)
        return Promise.reject(new CanopyOperationError(HOST_UNAVAILABLE));
      const initiated = params.revision === CORE_CHAT_EVENTS_INITIATED_REVISION;
      const cursor = params.cursor ?? null;
      if (params.scope === 'all')
        return Promise.resolve(openAll(cursor, initiated, sink));
      return Promise.resolve(
        openScoped(
          {
            projectId: params.scope.projectId,
            worktreeId: params.scope.worktreeId,
          },
          cursor,
          initiated,
          sink,
        ),
      );
    },
  };
}

export interface DaemonChatEventsModuleOptions {
  /** The composed host's events; undefined before start or after stop. */
  readonly getEvents: () => DaemonChatEvents | undefined;
}

/** `core.chat.events` over the chat host's publication (CAN-9199 S26). */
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
