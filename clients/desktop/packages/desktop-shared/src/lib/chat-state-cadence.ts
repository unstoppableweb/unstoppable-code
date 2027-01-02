import type {
  ChatRuntimeState,
  ChatStateChange,
  ChatStateChangedEvent,
} from '../types';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => jsonValuesEqual(value, right[index]))
    );
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(right, key) &&
      jsonValuesEqual(left[key], right[key]),
  );
}

function chatRuntimeOnlyActivityChanged(
  current: ChatRuntimeState | undefined,
  next: ChatRuntimeState,
): boolean {
  if (!current) return false;
  const { lastActivityAt: _currentActivity, ...currentRest } = current;
  const { lastActivityAt: _nextActivity, ...nextRest } = next;
  void _currentActivity;
  void _nextActivity;
  return jsonValuesEqual(currentRest, nextRest);
}

export type CardRevisionBefore = (run: {
  readonly chatId: string;
  readonly delegationId: string;
  readonly runGeneration: number;
}) => number | undefined;

function isStreamedChatStateChange(
  change: ChatStateChange,
  runtimeBefore: (chatId: string) => ChatRuntimeState | undefined,
  cardRevisionBefore: CardRevisionBefore | undefined,
): boolean {
  switch (change.type) {
    case 'delegation.card_state_updated':
      return (
        cardRevisionBefore !== undefined &&
        cardRevisionBefore(change) === change.cardRevision
      );
    case 'message.upserted':
      return true;
    case 'tab.metadata_patched':
      return (
        Object.keys(change.patch).length === 0 ||
        (Object.keys(change.patch).length === 1 &&
          Object.prototype.hasOwnProperty.call(change.patch, 'markerRevision'))
      );
    case 'transcript.updated':
      return change.reset !== true;
    case 'runtime.patched':
      return chatRuntimeOnlyActivityChanged(
        runtimeBefore(change.chatId),
        change.runtime,
      );
    default:
      return false;
  }
}

export function isStreamedChatStateEvent(
  event: ChatStateChangedEvent,
  runtimeBefore: (chatId: string) => ChatRuntimeState | undefined,
  cardRevisionBefore?: CardRevisionBefore,
): boolean {
  return (
    event.changes.length > 0 &&
    event.changes.every((change) =>
      isStreamedChatStateChange(change, runtimeBefore, cardRevisionBefore),
    )
  );
}

export function mergeChatStateChangedEvents(
  events: readonly [ChatStateChangedEvent, ...ChatStateChangedEvent[]],
): ChatStateChangedEvent {
  const [first] = events;
  if (events.length === 1) return first;
  const last = events[events.length - 1] ?? first;
  for (let index = 1; index < events.length; index += 1) {
    const previous = events[index - 1];
    const next = events[index];
    if (
      next.projectId !== first.projectId ||
      next.worktreeId !== first.worktreeId ||
      next.baseRevision !== previous.revision
    ) {
      throw new Error('Only contiguous events of one scope can be merged.');
    }
  }
  return {
    ...first,
    eventId: last.eventId,
    occurredAt: last.occurredAt,
    revision: last.revision,
    changes: events.flatMap((event) => event.changes),
  };
}

export const MAX_DECLARED_CHAT_STATE_SCOPES = 4096;
