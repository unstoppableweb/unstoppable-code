import {
  CORE_CHAT_EVENTS_INITIATED_REVISION,
  type CANOPY_STREAM_DEFINITIONS,
  type CanopyErrorPayload,
  type CanopyStreamCursor,
} from '@canopy/protocol/canopy-core';
import type { ChatStateChangedEvent } from '@canopy/desktop-shared/types';
import type {
  CanopyDispatcherStreamHandlerMap,
  CanopyHandlerContext,
} from '@canopy/core-runtime';
import { unservedRevision } from './core-chat-read-adapter';
import type { ChatEventsRoute } from './daemon-chat-events-route';
import { daemonOnly } from './daemon-chat-session';
import {
  assertWorkflowChatScopeAccess,
  isWorkflowChatScope,
  isWorkflowScopeVisibleNow,
  selectedWorkflowOwnerKeyNow,
  workflowScopeOfRequest,
} from '../pipeline-editor/workflow-scope-access';

type EventsHandler = Pick<
  CanopyDispatcherStreamHandlerMap<typeof CANOPY_STREAM_DEFINITIONS>,
  'core.chat.events'
>;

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
  route: ChatEventsRoute,
  captureEvent: (
    event: ChatStateChangedEvent,
    context: CanopyHandlerContext,
  ) => ((cursor: CanopyStreamCursor | null) => void) | void,
): { handlers: EventsHandler } {
  return {
    handlers: {
      'core.chat.events': withVisibleWorkflowChatEvents(
        (params, context, sink): Promise<() => void> => {
          if (
            (params.revision !== undefined &&
              params.revision !== CORE_CHAT_EVENTS_INITIATED_REVISION) ||
            (params.scope !== 'all' && params.scope.chatId !== undefined)
          )
            return Promise.reject(unservedRevision());
          if (!route.selected())
            return Promise.reject(daemonOnly('core.chat.events'));
          return route.open(params, context, sink, (event) =>
            captureEvent(event, context),
          );
        },
      ),
    },
  };
}

const MAIN_CHAT_EVENT_CONSUMERS: ReadonlySet<string> = new Set([
  'electron-main-chat-push',
  'electron-main-initiated-presentation',
]);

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
