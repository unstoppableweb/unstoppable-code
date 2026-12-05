import { readMcpActivationRecord } from '@canopy/protocol/mcp-servers';
import {
  CANOPY_STREAM_DEFINITIONS,
  CORE_CHAT_EVENTS_INITIATED_REVISION,
  type CanopyErrorPayload,
  type CanopyStreamCursor,
  type CanopyStreamItem,
} from '@canopy/protocol/canopy-core';
import type {
  ChatStateChangedEvent,
  ChatStateCommandPort,
  ChatTabMetadataPatch,
  PersistedChatMessage,
  PersistedChatBlock,
} from '@canopy/desktop-shared/types';
import type {
  CanopyDispatcherStreamHandlerMap,
  CanopyHandlerContext,
} from '@canopy/core-runtime';
import { projectChatRuntime } from '../services/chat-state-projection';
import type { ChatEventReplayLog } from './chat-event-replay-log';
import { unservedRevision } from './core-chat-read-adapter';
import {
  assertWorkflowChatScopeAccess,
  isWorkflowChatScope,
  isWorkflowScopeVisibleNow,
  selectedWorkflowOwnerKeyNow,
  workflowScopeOfRequest,
} from '../pipeline-editor/workflow-scope-access';

const LIVE_WINDOW = 128;
const MAX_CURSOR_ALIASES = 128;
type EventsHandler = Pick<
  CanopyDispatcherStreamHandlerMap<typeof CANOPY_STREAM_DEFINITIONS>,
  'core.chat.events'
>;

function withoutField<T extends object, K extends keyof T>(
  value: T,
  key: K,
): Omit<T, K> {
  const portable = { ...value };
  Reflect.deleteProperty(portable, key);
  return portable;
}

function projectBlock(block: PersistedChatBlock): object | null {
  if (block.type === 'mcp_activation') {
    const record = readMcpActivationRecord(block.record);
    return record ? { type: 'mcp_activation', record } : null;
  }
  if (block.type === 'image') return withoutField(block, 'path');
  if (block.type === 'file_references')
    return {
      ...block,
      references: block.references.map((reference) =>
        withoutField(withoutField(reference, 'absolutePath'), 'displayPath'),
      ),
    };
  if (block.type === 'compaction_info')
    return withoutField(block, 'transcriptPath');
  if (block.type === 'revert_info')
    return withoutField(block, 'attachmentPath');
  return block;
}

// Allowlist: host-neutral scalar tab metadata. Other tab fields can carry host
// paths or host-only state (approval rules, stale-session file references).
const PORTABLE_TAB_FIELDS = [
  'title',
  'customTitle',
  'description',
  'fileViewMode',
  'pinned',
  'planMode',
  'approvalMode',
  'thinkingLevel',
  'thinkingLevelExplicit',
  'model',
  'modelSelectionMode',
  'modelExplicitlyChosen',
  'providerType',
  'codexFastModeEnabled',
  'modelConfig',
  'interfaceMode',
  'unread',
  'hasOutstandingProposal',
  'latestRevisionNumber',
  'proposalMode',
  'trackedPlanId',
  'trackedPlanReviewStatus',
  'autoArchive',
  'lastAcceptedUserMessageId',
] as const satisfies readonly (keyof ChatTabMetadataPatch)[];

function pickPortableTabFields(
  value: Partial<Record<(typeof PORTABLE_TAB_FIELDS)[number], unknown>>,
): Record<string, unknown> {
  const portable: Record<string, unknown> = {};
  for (const key of PORTABLE_TAB_FIELDS)
    if (Object.prototype.hasOwnProperty.call(value, key))
      portable[key] = value[key];
  return portable;
}

function projectMessage(
  message: PersistedChatMessage,
): Omit<PersistedChatMessage, 'blocks'> & { blocks: object[] } {
  const projected = { ...message };
  delete projected.attachmentPaths;
  delete projected.attachmentPromptContexts;
  // Hidden messages are host-only orchestration input; keep identity, drop content.
  if (message.hidden) return { ...projected, blocks: [] };
  return {
    ...projected,
    blocks: message.blocks.flatMap((block) => {
      const portable = projectBlock(block);
      return portable ? [portable] : [];
    }),
  };
}

type ChatStateChange = ChatStateChangedEvent['changes'][number];

// Revision 4's `chat.initiated` (CAN-4174). A subscription that didn't ask for
// revision 4 gets the change that stands in for it, as revision 3 does for
// `sandbox.changed`: an empty patch that changes nothing and keeps the batch,
// and its revision, whole.
function initiatedStandIn(
  change: Extract<ChatStateChange, { type: 'chat.initiated' }>,
): Extract<ChatStateChange, { type: 'tab.metadata_patched' }> {
  return { type: 'tab.metadata_patched', tabId: change.chatId, patch: {} };
}

/**
 * The event for the legacy `chat:state-changed` push, which remote
 * controllers also receive, with the revision 4 stand-in in place of every
 * `chat.initiated`. An event without one is returned as is.
 */
export function legacyChatStateEvent(
  event: ChatStateChangedEvent,
): ChatStateChangedEvent {
  if (!event.changes.some((change) => change.type === 'chat.initiated'))
    return event;
  return {
    ...event,
    changes: event.changes.map((change) =>
      change.type === 'chat.initiated' ? initiatedStandIn(change) : change,
    ),
  };
}

function projectEvent(
  event: ChatStateChangedEvent,
  initiated: boolean,
): object {
  return {
    ...event,
    changes: event.changes.map((change) => {
      // Already portable; no host-path projection or synthetic message.
      if (change.type === 'delegation.card_state_updated') return change;
      if (change.type === 'tab.upserted')
        return {
          ...change,
          tab: {
            ...pickPortableTabFields(change.tab),
            id: change.tab.id,
            title: change.tab.title,
            createdAt: change.tab.createdAt,
            ...(change.tab.kind === undefined ? {} : { kind: change.tab.kind }),
            messages: change.tab.messages.map(projectMessage),
          },
        };
      if (change.type === 'tab.metadata_patched')
        return { ...change, patch: pickPortableTabFields(change.patch) };
      if (change.type === 'message.upserted')
        return { ...change, message: projectMessage(change.message) };
      if (change.type === 'messages.replaced')
        return {
          ...change,
          messages: change.messages.map(projectMessage),
        };
      if (change.type === 'chat.initiated')
        return initiated ? change : initiatedStandIn(change);
      if (change.type === 'runtime.patched') {
        const runtime = projectChatRuntime(change.runtime);
        delete runtime.queuedMessages;
        delete runtime.turn;
        return { ...change, runtime };
      }
      return change;
    }),
  };
}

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

export function createCoreChatEventsAdapter(
  getPort: () => ChatStateCommandPort | null,
  // Runs before emit so synchronous (onFrame) consumers can resolve the event;
  // the returned callback receives the assigned cursor, or null if not emitted.
  captureEvent: (
    event: ChatStateChangedEvent,
    context: CanopyHandlerContext,
  ) => ((cursor: CanopyStreamCursor | null) => void) | void,
  replay: ChatEventReplayLog,
): { handlers: EventsHandler; closeLegacy: () => void } {
  const history: Array<{
    cursors: Array<{
      daemonEpoch: string;
      sequence: number;
      scopeKey: string;
    }>;
    event: ChatStateChangedEvent;
  }> = [];
  let active = 0;
  let legacyActiveUnsubscribe: (() => void) | undefined;
  let legacyStrandedUnsubscribe: (() => void) | undefined;
  let legacyClosed = false;
  const legacyBacklog: ChatStateChangedEvent[] = [];
  const portableMemos = {
    standIn: new WeakMap<
      ChatStateChangedEvent,
      CanopyStreamItem<'core.chat.events'> | null
    >(),
    initiated: new WeakMap<
      ChatStateChangedEvent,
      CanopyStreamItem<'core.chat.events'> | null
    >(),
  };
  const portableItem = (
    event: ChatStateChangedEvent,
    initiated: boolean,
  ): CanopyStreamItem<'core.chat.events'> | null => {
    const portable = initiated
      ? portableMemos.initiated
      : portableMemos.standIn;
    const memo = portable.get(event);
    if (memo !== undefined) return memo;
    const parsed = CANOPY_STREAM_DEFINITIONS['core.chat.events'].item.safeParse(
      projectEvent(event, initiated),
    );
    const item = parsed.success ? parsed.data : null;
    portable.set(event, item);
    return item;
  };
  const openScoped = (
    scope: { projectId: string; worktreeId: string },
    cursor: CanopyStreamCursor | null,
    initiated: boolean,
    sink: Parameters<EventsHandler['core.chat.events']>[2],
  ): Promise<() => void> => {
    if (!replay.attach()) throw new Error('Chat state service is unavailable.');
    const resumed = replay.resume(scope, cursor);
    if (resumed.kind === 'snapshot_required') {
      sink.end('error', snapshotRequired(OPEN_SNAPSHOT_MESSAGE));
      return Promise.resolve((): void => undefined);
    }
    const epoch = resumed.epoch;
    let position = cursor ? cursor.sequence : null;
    let ended = false;
    let unlisten = (): void => undefined;
    const endLost = (): void => {
      if (ended) return;
      ended = true;
      unlisten();
      sink.end('error', snapshotRequired(LIVE_SNAPSHOT_MESSAGE));
    };
    const deliver = (event: ChatStateChangedEvent): void => {
      if (ended) return;
      if (position !== null && event.revision <= position) return;
      if (position !== null && event.baseRevision > position) return endLost();
      const item = portableItem(event, initiated);
      if (!item) return endLost();
      // Before emitting: onFrame runs synchronously and may publish the next batch.
      position = event.revision;
      if (
        sink.emitAt({ daemonEpoch: epoch, sequence: event.revision }, item) ===
        null
      ) {
        ended = true;
        unlisten();
      }
    };
    // Follow before replaying: a batch published from a replayed frame's
    // callback waits behind the replay instead of bypassing this stream.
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
    for (const event of resumed.events) deliver(event);
    for (let index = 0; index < pending.length; index += 1)
      deliver(pending[index]);
    replaying = false;
    return Promise.resolve((): void => {
      ended = true;
      unlisten();
    });
  };
  return {
    closeLegacy: (): void => {
      legacyClosed = true;
      legacyActiveUnsubscribe?.();
      legacyStrandedUnsubscribe?.();
      legacyActiveUnsubscribe = undefined;
      legacyStrandedUnsubscribe = undefined;
      legacyBacklog.length = 0;
      if (active === 0) history.length = 0;
    },
    handlers: {
      'core.chat.events': withVisibleWorkflowChatEvents(
        (params, context, sink): Promise<() => void> => {
          // Revision 4 only (CAN-4174), served but not advertised. Revisions 2,
          // 3 and 5 carry a cloud chat's meters, sandbox and agent work
          // (CAN-6746), and revision 6's chatId narrows a cloud chat's
          // recipient stream (CAN-6924), which desktop lacks.
          if (
            (params.revision !== undefined &&
              params.revision !== CORE_CHAT_EVENTS_INITIATED_REVISION) ||
            (params.scope !== 'all' && params.scope.chatId !== undefined)
          )
            return Promise.reject(unservedRevision());
          const initiated =
            params.revision === CORE_CHAT_EVENTS_INITIATED_REVISION;
          if (params.scope !== 'all')
            return openScoped(
              params.scope,
              params.cursor ?? null,
              initiated,
              sink,
            );
          const port = getPort();
          if (!port) throw new Error('Chat state service is unavailable.');
          const legacy =
            context.caller.clientInstanceId === LEGACY_CHAT_PUSH_CLIENT;
          const scopeKey = 'all';
          if (legacy) {
            legacyStrandedUnsubscribe?.();
            legacyStrandedUnsubscribe = undefined;
          }
          active += 1;
          let replaying = true;
          const pending: ChatStateChangedEvent[] = [];
          const deliver = (
            event: ChatStateChangedEvent,
          ): CanopyStreamCursor | null => {
            const item = CANOPY_STREAM_DEFINITIONS[
              'core.chat.events'
            ].item.parse(projectEvent(event, initiated));
            const settleCapture = captureEvent(event, context);
            const cursor = sink.emit(item, (assignedCursor) => {
              settleCapture?.(assignedCursor);
              const existing = history.find((entry) => entry.event === event);
              if (existing) {
                existing.cursors.push({ ...assignedCursor, scopeKey });
                if (existing.cursors.length > MAX_CURSOR_ALIASES)
                  existing.cursors.shift();
              } else {
                history.push({
                  cursors: [{ ...assignedCursor, scopeKey }],
                  event,
                });
                if (history.length > LIVE_WINDOW) history.shift();
              }
            });
            if (!cursor) settleCapture?.(null);
            return cursor;
          };
          const unsubscribe = port.subscribe((event) => {
            if (!history.some((entry) => entry.event === event)) {
              history.push({ cursors: [], event });
              if (history.length > LIVE_WINDOW) history.shift();
            }
            if (replaying) pending.push(event);
            else if (deliver(event) === null && legacy)
              legacyBacklog.push(event);
          });
          if (legacy) legacyActiveUnsubscribe = unsubscribe;
          const cursor = params.cursor;
          if (cursor) {
            const index = history.findIndex((entry) =>
              entry.cursors.some(
                (issued) =>
                  issued.daemonEpoch === cursor.daemonEpoch &&
                  issued.sequence === cursor.sequence &&
                  issued.scopeKey === scopeKey,
              ),
            );
            if (index < 0) {
              sink.end('error', snapshotRequired(OPEN_SNAPSHOT_MESSAGE));
            } else {
              for (const entry of history.slice(index + 1))
                deliver(entry.event);
            }
          }
          replaying = false;
          const backlog = legacy ? legacyBacklog.splice(0) : [];
          for (const event of [...backlog, ...pending]) {
            if (deliver(event) === null && legacy) legacyBacklog.push(event);
          }
          return Promise.resolve(() => {
            if (legacy && !legacyClosed && !context.signal.aborted) {
              legacyActiveUnsubscribe = undefined;
              legacyStrandedUnsubscribe = unsubscribe;
            } else unsubscribe();
            active -= 1;
            if (active === 0 && !legacyStrandedUnsubscribe) history.length = 0;
          });
        },
      ),
    },
  };
}

const LEGACY_CHAT_PUSH_CLIENT = 'electron-main-chat-push';
// Main's own consumers of every scope's events, which never leave main:
// the legacy chat push, whose window delivery passes the outbound gate, and
// the Orchestrator's reaction to Bot chat initiations.
const MAIN_CHAT_EVENT_CONSUMERS: ReadonlySet<string> = new Set([
  LEGACY_CHAT_PUSH_CLIENT,
  'electron-main-initiated-presentation',
]);

/**
 * CAN-8244 phase 01f2: `core.chat.events` without the events of workflow
 * assistant scopes the selected owner may not see. A workflow scope's own
 * stream is checked before it opens and ends with snapshotRequired as soon
 * as its owner is no longer selected, so the client reads a fresh, checked
 * snapshot. A stream of every scope leaves out each hidden scope's events
 * as they are emitted. Main's legacy chat push is not filtered here: its
 * window delivery passes the outbound message gate.
 */
export function withVisibleWorkflowChatEvents(
  open: EventsHandler['core.chat.events'],
): EventsHandler['core.chat.events'] {
  return async (params, context, sink) => {
    if (params.scope !== 'all') {
      const scope = params.scope;
      if (!isWorkflowChatScope(scope.projectId, scope.worktreeId))
        return open(params, context, sink);
      await assertWorkflowChatScopeAccess(scope.projectId, scope.worktreeId);
      let ended = false;
      const hidden = (): boolean => {
        if (ended) return true;
        if (isWorkflowScopeVisibleNow(scope.projectId, scope.worktreeId))
          return false;
        ended = true;
        sink.end('error', snapshotRequired(LIVE_SNAPSHOT_MESSAGE));
        return true;
      };
      return open(params, context, {
        buffered: () => sink.buffered?.() ?? 0,
        emit: (item, onCursorAssigned) =>
          hidden() ? null : sink.emit(item, onCursorAssigned),
        emitAt: (cursor, item) => (hidden() ? null : sink.emitAt(cursor, item)),
        end: (outcome, error) => {
          ended = true;
          sink.end(outcome, error);
        },
        endAt: (cursor, outcome, error) => {
          ended = true;
          sink.endAt(cursor, outcome, error);
        },
      });
    }
    if (MAIN_CHAT_EVENT_CONSUMERS.has(context.caller.clientInstanceId))
      return open(params, context, sink);
    // A stream that left out a workflow event is bound to the owner selected
    // when it did: its later cursors skipped that event, so they never
    // resume under another owner, and the stream ends with snapshotRequired
    // once another owner is selected. A stream that hid nothing is unbound.
    const resumedFrom = params.cursor ?? null;
    const resumedOwner =
      resumedFrom === null
        ? undefined
        : skippingCursorOwners.get(cursorKey(resumedFrom));
    if (
      resumedOwner !== undefined &&
      resumedOwner !== selectedWorkflowOwnerKeyNow()
    ) {
      sink.end('error', snapshotRequired(OPEN_SNAPSHOT_MESSAGE));
      return (): void => undefined;
    }
    // Bound at the first left-out event, to the owner selected then.
    let owner = resumedOwner;
    let skipped = resumedOwner !== undefined;
    let ended = false;
    const ownerChanged = (): boolean => {
      if (ended) return true;
      if (!skipped || selectedWorkflowOwnerKeyNow() === owner) return false;
      ended = true;
      sink.end('error', snapshotRequired(LIVE_SNAPSHOT_MESSAGE));
      return true;
    };
    const visible = (item: unknown): boolean => {
      const scope = workflowScopeOfRequest(item);
      if (
        scope === null ||
        isWorkflowScopeVisibleNow(scope.projectId, scope.worktreeId)
      )
        return true;
      if (!skipped) {
        skipped = true;
        owner = selectedWorkflowOwnerKeyNow();
      }
      return false;
    };
    const remember = (cursor: CanopyStreamCursor): void => {
      if (owner !== undefined) rememberSkippingCursor(cursor, owner);
    };
    return open(params, context, {
      buffered: () => sink.buffered?.() ?? 0,
      emit: (item, onCursorAssigned) =>
        ownerChanged() || !visible(item)
          ? null
          : sink.emit(item, (cursor) => {
              remember(cursor);
              onCursorAssigned?.(cursor);
            }),
      emitAt: (cursor, item) => {
        if (ownerChanged() || !visible(item)) return null;
        remember(cursor);
        return sink.emitAt(cursor, item);
      },
      end: (outcome, error) => {
        ended = true;
        sink.end(outcome, error);
      },
      endAt: (cursor, outcome, error) => {
        ended = true;
        sink.endAt(cursor, outcome, error);
      },
    });
  };
}

/** Cursors issued past a left-out workflow event, with their owner. */
const skippingCursorOwners = new Map<string, string>();
const MAX_SKIPPING_CURSORS = 1_024;

function cursorKey(cursor: CanopyStreamCursor): string {
  return `${cursor.daemonEpoch}:${cursor.sequence}`;
}

function rememberSkippingCursor(
  cursor: CanopyStreamCursor,
  owner: string,
): void {
  const key = cursorKey(cursor);
  skippingCursorOwners.delete(key);
  skippingCursorOwners.set(key, owner);
  while (skippingCursorOwners.size > MAX_SKIPPING_CURSORS) {
    const oldest = skippingCursorOwners.keys().next();
    if (oldest.done) break;
    skippingCursorOwners.delete(oldest.value);
  }
}
