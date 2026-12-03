import {
  EMPTY_AGENT_TASK_FOLD,
  applyAgentTaskFrame,
  applyAgentTaskTurnIdentity,
  applyAgentTaskUpsert,
} from '@/lib/cloud/agent-task-fold';
import type {
  ConversationChangedEvent,
  ConversationMessage,
  ConversationSnapshot,
  ConversationTurn,
} from '@/lib/cloud/conversation-v2-wire';
import { parseConversationChangedEvent } from '@/lib/cloud/conversation-v2-wire';
import {
  CONVERSATION_SESSION_REBOUND,
  type ConversationBinding,
  type ConversationStreamFrame,
} from '../transport/conversation-v2-transport-contract';
import {
  compareDecimal,
  compareMessages,
  compareTurns,
  historySegmentOf,
} from '@/lib/cloud/turn-order';
import type {
  ConversationV2Event,
  ConversationV2InitialOptions,
  ConversationV2Recovery,
  ConversationV2State,
  ConversationWakeParked,
  DeliveryOutboxEntry,
  ProvisionalConversationOutput,
} from './types';
import {
  readWireTaskId,
  cloudWireFrameTaskId,
  parseWireFrame,
  type CloudAgentTask,
  type CloudAgentTaskError,
  type CloudCoreToolActivity,
} from '@/lib/cloud/core-wire';
import { isEditableDelivery } from './effects';
import {
  withChangedBackgroundWork,
  withSnapshotBackgroundWork,
} from './background-work';
import { keptSettingsWarningOf } from '@/lib/cloud/kept-settings-warnings-wire';
import { withKeptSettingsWarnings } from './kept-settings-warnings';
import {
  appendToolActivity,
  liveToolActivity,
  mergeDurableToolActivity,
  mergeHistoryToolActivity,
  toolActivitySourceKey,
} from './tool-activity';

function withAgentTasks(
  state: ConversationV2State,
  tasks: readonly CloudAgentTask[] | undefined,
  errors?: readonly CloudAgentTaskError[],
): ConversationV2State {
  let agentTaskLive = state.agentTaskLive;
  for (const task of tasks ?? [])
    agentTaskLive = applyAgentTaskUpsert(agentTaskLive, task) ?? agentTaskLive;
  for (const error of errors ?? [])
    agentTaskLive =
      applyAgentTaskFrame(agentTaskLive, error.taskId, {
        type: 'task.error',
        ...error,
      }) ?? agentTaskLive;
  return agentTaskLive === state.agentTaskLive
    ? state
    : { ...state, agentTaskLive };
}

/** The state with `wakeParked`, kept as is when nothing changed. */
function withWakeParked(
  state: ConversationV2State,
  wakeParked: ConversationWakeParked | null | undefined,
): ConversationV2State {
  const current = state.wakeParked;
  if (
    current === wakeParked ||
    (current != null &&
      wakeParked != null &&
      current.reason === wakeParked.reason &&
      current.since === wakeParked.since)
  )
    return state;
  return { ...state, wakeParked };
}

const DEFAULT_RECOVERY_BUFFER_LIMIT = 256;

function sameBinding(
  left: ConversationBinding,
  right: ConversationBinding,
): boolean {
  return (
    left.chatId === right.chatId &&
    left.sessionId === right.sessionId &&
    left.protocolVersion === right.protocolVersion &&
    left.bindingGeneration === right.bindingGeneration
  );
}

function sameActor(
  left: ConversationV2State['actor'],
  right: ConversationV2State['actor'],
): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.isOwner === right.isOwner &&
      left.capabilities.length === right.capabilities.length &&
      left.capabilities.every(
        (capability, index) => capability === right.capabilities[index],
      ))
  );
}

function matchesBoundPayload(
  binding: ConversationBinding,
  value: { readonly protocolVersion: number; readonly sessionId: string },
): boolean {
  return value.protocolVersion === 2 && value.sessionId === binding.sessionId;
}

/** Whether `message` comes strictly before `boundary` in transcript order. */
function precedesMessage(
  message: ConversationMessage,
  boundary: ConversationMessage,
): boolean {
  const segment = historySegmentOf(message) - historySegmentOf(boundary);
  return segment < 0 || (segment === 0 && message.seq < boundary.seq);
}

function sortedMessages(
  values: Iterable<ConversationMessage>,
): ConversationMessage[] {
  return [...values].sort(compareMessages);
}

function sortedTurns(values: Iterable<ConversationTurn>): ConversationTurn[] {
  return [...values].sort(compareTurns);
}

function isPendingTurn(turn: ConversationTurn): boolean {
  return turn.status === 'QUEUED' || turn.status === 'RUNNING';
}

// Shared with the persistence merge: rows a bounded canonical snapshot omits
// are pruned, and only history proven older than the snapshot window survives.
export function mergeSnapshotHistory(
  state: ConversationV2State,
  snapshotMessages: readonly ConversationMessage[],
  snapshotTurns: readonly ConversationTurn[],
): {
  readonly messages: ConversationMessage[];
  readonly turns: ConversationTurn[];
} {
  const messages = new Map(
    snapshotMessages.map((message) => [message.id, message]),
  );
  const turns = new Map(snapshotTurns.map((turn) => [turn.turnId, turn]));
  const retainedTurnIds = new Set<string>();
  const oldestSnapshotTurn = sortedTurns(snapshotTurns)[0];
  for (const turn of state.turns) {
    if (
      !turns.has(turn.turnId) &&
      !isPendingTurn(turn) &&
      oldestSnapshotTurn !== undefined &&
      compareTurns(turn, oldestSnapshotTurn) < 0
    ) {
      turns.set(turn.turnId, turn);
      retainedTurnIds.add(turn.turnId);
    }
  }
  const oldestSnapshotMessage = sortedMessages(snapshotMessages)[0];
  for (const message of state.messages) {
    if (
      !messages.has(message.id) &&
      oldestSnapshotMessage !== undefined &&
      precedesMessage(message, oldestSnapshotMessage) &&
      (message.turnId === null || retainedTurnIds.has(message.turnId))
    ) {
      messages.set(message.id, message);
    }
  }
  return {
    messages: sortedMessages(messages.values()),
    turns: sortedTurns(turns.values()),
  };
}

/**
 * Earlier-session availability can change without the current session's state
 * version changing. An incomplete read is sticky until a fresh read reaches
 * the end of the untruncated chain; a bounded snapshot cannot clear it.
 */
function withHistoryCompleteness(
  state: ConversationV2State,
  read: Pick<
    ConversationSnapshot,
    'messages' | 'historyIncomplete' | 'hasMoreHistory' | 'historyCursor'
  >,
  authoritative: boolean,
): ConversationV2State {
  const incomplete =
    read.historyIncomplete === true ||
    read.messages.some((message) => message.historyIncomplete === true);
  const complete =
    authoritative &&
    !incomplete &&
    !read.hasMoreHistory &&
    read.historyCursor === null;
  const historyIncomplete = incomplete
    ? true
    : complete
      ? false
      : state.historyIncomplete;
  const messages =
    complete &&
    state.messages.some((message) => message.historyIncomplete === true)
      ? state.messages.map((message) =>
          message.historyIncomplete === true
            ? { ...message, historyIncomplete: undefined }
            : message,
        )
      : state.messages;
  return historyIncomplete === state.historyIncomplete &&
    messages === state.messages
    ? state
    : { ...state, historyIncomplete, messages };
}

/** Whether two parsed rows hold the same values, whatever their key order. */
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameJson(item, right[index]))
    );
  if (
    typeof left !== 'object' ||
    typeof right !== 'object' ||
    left === null ||
    right === null
  )
    return false;
  const keys = (value: object) =>
    Object.keys(value).filter((key) => Reflect.get(value, key) !== undefined);
  const leftKeys = keys(left);
  return (
    leftKeys.length === keys(right).length &&
    leftKeys.every((key) =>
      sameJson(Reflect.get(left, key), Reflect.get(right, key)),
    )
  );
}

/** Refresh the chain without rolling back same-version current-session streams. */
function withSameVersionSnapshotHistory(
  state: ConversationV2State,
  snapshot: ConversationSnapshot,
  historyWasIncomplete: boolean,
): ConversationV2State {
  const heldMessages = new Map(
    state.messages.map((message) => [message.id, message]),
  );
  const heldTurns = new Map(state.turns.map((turn) => [turn.turnId, turn]));
  const recoveredRows =
    snapshot.messages.some((message) => !heldMessages.has(message.id)) ||
    snapshot.turns.some((turn) => !heldTurns.has(turn.turnId));
  // An earlier session's rows are the read's: its tool details can load on a
  // later read at the same version (CAN-6924).
  const earlierMessages = snapshot.messages.filter(
    (message) => historySegmentOf(message) < 0,
  );
  const earlierTurns = snapshot.turns.filter(
    (turn) => historySegmentOf(turn) < 0,
  );
  const refreshed =
    earlierMessages.some(
      (message) => !sameJson(message, heldMessages.get(message.id)),
    ) ||
    earlierTurns.some((turn) => !sameJson(turn, heldTurns.get(turn.turnId)));
  // A recovered or exhausted chain needs the fresh read's cursor. A bounded
  // reread of rows already loaded must keep any deeper paging progress.
  const rebaseCursor =
    recoveredRows ||
    (historyWasIncomplete &&
      (!state.hasMoreHistory ||
        !snapshot.hasMoreHistory ||
        state.historySnapshotStateVersion !== snapshot.stateVersion));
  if (!rebaseCursor && !refreshed) return state;
  // The same version: nothing the server holds changed, so the read only
  // adds the rows it holds that the tab lacks, a wider window's included,
  // and a held row wins, live or restored by Load older, except an earlier
  // session's row the read carries (CAN-6924). Every row of the window is
  // then held, so its cursor passes none uninstalled.
  const messages = sortedMessages(
    new Map(
      [...snapshot.messages, ...state.messages, ...earlierMessages].map(
        (message) => [message.id, message],
      ),
    ).values(),
  );
  const turns = sortedTurns(
    new Map(
      [...snapshot.turns, ...state.turns, ...earlierTurns].map((turn) => [
        turn.turnId,
        turn,
      ]),
    ).values(),
  );
  return {
    ...state,
    messages,
    turns,
    hasMoreHistory: rebaseCursor
      ? snapshot.hasMoreHistory
      : state.hasMoreHistory,
    historyCursor: rebaseCursor ? snapshot.historyCursor : state.historyCursor,
    historySnapshotStateVersion: rebaseCursor
      ? snapshot.stateVersion
      : state.historySnapshotStateVersion,
  };
}

function pendingTurnCount(turns: readonly ConversationTurn[]): number {
  return turns.filter(
    (turn) => turn.status === 'QUEUED' || turn.status === 'RUNNING',
  ).length;
}

function acceptedRequestIds(
  messages: readonly ConversationMessage[],
  turns: readonly ConversationTurn[],
): Set<string> {
  return new Set([
    ...messages.flatMap((message) =>
      message.clientRequestId ? [message.clientRequestId] : [],
    ),
    ...turns.map((turn) => turn.clientRequestId),
  ]);
}

function isContinuationFailedDelivery(entry: DeliveryOutboxEntry): boolean {
  return (
    entry.status === 'failed' && entry.lastErrorCode === 'continuation_failed'
  );
}

export function withoutEditHold(
  entry: DeliveryOutboxEntry,
): DeliveryOutboxEntry {
  if (entry.editHeld !== true) return entry;
  const { editHeld, ...rest } = entry;
  void editHeld;
  return rest;
}

function requeueContinuationFailedDelivery(
  entry: DeliveryOutboxEntry,
): DeliveryOutboxEntry {
  return isContinuationFailedDelivery(entry)
    ? {
        ...entry,
        input: { ...entry.input, deliveryRetry: true },
        status: 'queued',
        nextAttemptAtMs: undefined,
        lastError: undefined,
        lastErrorCode: undefined,
        lastErrorStatus: undefined,
      }
    : entry;
}

function retireAcceptedDeliveries(
  state: ConversationV2State,
  retireByStateVersion = false,
): ConversationV2State {
  const accepted = acceptedRequestIds(state.messages, state.turns);
  const outbox = state.outbox.filter(
    (entry) =>
      !accepted.has(entry.clientRequestId) &&
      !(
        retireByStateVersion &&
        entry.status === 'accepted' &&
        entry.acceptedStateVersion !== undefined &&
        state.stateVersion !== null &&
        compareDecimal(state.stateVersion, entry.acceptedStateVersion) >= 0
      ),
  );
  return outbox.length === state.outbox.length ? state : { ...state, outbox };
}

function applyChanged(
  state: ConversationV2State,
  event: ConversationChangedEvent,
): ConversationV2State {
  const messages = new Map(
    state.messages.map((message) => [message.id, message]),
  );
  const turns = new Map(state.turns.map((turn) => [turn.turnId, turn]));
  let sessionStatus = state.sessionStatus;
  let agentTaskLive = state.agentTaskLive;
  for (const change of event.changes) {
    if (change.type === 'message.upsert') {
      messages.set(change.message.id, change.message);
    } else if (change.type === 'turn.upsert') {
      turns.set(change.turn.turnId, change.turn);
    } else if (change.type === 'task.upsert' && change.task !== null) {
      agentTaskLive =
        applyAgentTaskUpsert(agentTaskLive, change.task) ?? agentTaskLive;
    } else if (
      change.type === 'session.lifecycle' &&
      change.sessionId === state.binding.sessionId
    ) {
      sessionStatus = change.status;
    }
  }
  const completion = event.completion;
  const validCompletion =
    completion !== undefined &&
    completion.sessionId === state.binding.sessionId &&
    completion.stateVersion === event.stateVersion &&
    completion.turn.inferenceRunId === completion.inferenceRunId &&
    completion.turn.assistantMessageId === completion.assistantMessageId &&
    completion.message.id === completion.assistantMessageId &&
    completion.message.turnId === completion.turn.turnId &&
    completion.message.role === 'ASSISTANT';
  if (validCompletion) {
    turns.set(completion.turn.turnId, completion.turn);
    messages.set(completion.message.id, completion.message);
  }
  const command = event.command;
  if (
    command !== undefined &&
    command.sessionId === state.binding.sessionId &&
    command.stateVersion === event.stateVersion
  ) {
    if (
      command.kind === 'edited' &&
      command.message.id === command.turn.userMessageId &&
      command.message.turnId === command.turn.turnId
    ) {
      turns.set(command.turn.turnId, command.turn);
      messages.set(command.message.id, command.message);
    } else if (command.kind === 'cancelled') {
      turns.set(command.turn.turnId, command.turn);
    } else if (command.kind === 'promoted') {
      for (const turn of command.turns) turns.set(turn.turnId, turn);
    }
  }
  const nextMessages = sortedMessages(messages.values());
  const nextTurns = sortedTurns(turns.values());
  const provisional =
    validCompletion &&
    state.provisional?.turnId === completion.turn.turnId &&
    state.provisional.inferenceRunId === completion.inferenceRunId &&
    state.provisional.sourceKey === completion.sourceKey
      ? null
      : state.provisional;
  return retireAcceptedDeliveries({
    ...withWakeParked(
      state,
      event.wakeParked === undefined ? state.wakeParked : event.wakeParked,
    ),
    agentTaskLive,
    status: 'ready',
    stateVersion: event.stateVersion,
    queuedEditHoldSupported:
      event.capabilities?.queuedEditHold === true &&
      (state.queuedEditHoldUnsupportedVersion === undefined ||
        compareDecimal(
          event.stateVersion,
          state.queuedEditHoldUnsupportedVersion,
        ) > 0),
    messages: nextMessages,
    turns: nextTurns,
    pendingTurnCount: pendingTurnCount(nextTurns),
    sessionStatus,
    provisional,
  });
}

function drainContiguous(
  state: ConversationV2State,
  first: ConversationChangedEvent,
  recovery: ConversationV2Recovery | null,
): ConversationV2State {
  let next = withChangedBackgroundWork(applyChanged(state, first), first);
  const buffered = [...(recovery?.buffered ?? [])].filter(
    (event) => event.stateVersion !== first.stateVersion,
  );
  while (next.stateVersion !== null) {
    const index = buffered.findIndex(
      (event) => event.previousStateVersion === next.stateVersion,
    );
    if (index < 0) break;
    const [event] = buffered.splice(index, 1);
    next = withChangedBackgroundWork(applyChanged(next, event), event);
  }
  const resolved = buffered.length === 0;
  return {
    ...next,
    status: resolved ? 'ready' : 'recovering',
    recovery: resolved || recovery === null ? null : { ...recovery, buffered },
    // A stream-resolved gap no longer needs the failed snapshot; leaving the
    // error set would suppress the recover effect for the next gap.
    snapshotError: resolved ? null : next.snapshotError,
  };
}

function bufferGap(
  state: ConversationV2State,
  event: ConversationChangedEvent,
): ConversationV2State {
  if (
    state.recovery?.buffered.some(
      (buffered) => buffered.stateVersion === event.stateVersion,
    )
  ) {
    return state;
  }
  const buffered = [...(state.recovery?.buffered ?? []), event];
  if (buffered.length > state.recoveryBufferLimit) {
    return {
      ...state,
      status: 'recovering',
      recovery: {
        generation: (state.recovery?.generation ?? 1) + 1,
        reason: 'buffer-overflow',
        buffered: [event],
      },
    };
  }
  return {
    ...state,
    status: 'recovering',
    recovery: {
      generation: state.recovery?.generation ?? 1,
      reason: state.recovery?.reason ?? 'version-gap',
      buffered,
    },
  };
}

function frameLink(payload: unknown): ProvisionalConversationOutput | null {
  if (!isRecord(payload)) return null;
  if (
    typeof payload.sourceKey !== 'string' ||
    payload.sourceKey.length === 0 ||
    typeof payload.turnId !== 'string' ||
    payload.turnId.length === 0 ||
    typeof payload.userMessageId !== 'string' ||
    payload.userMessageId.length === 0 ||
    typeof payload.inferenceRunId !== 'string' ||
    payload.inferenceRunId.length === 0 ||
    typeof payload.executionGeneration !== 'number' ||
    !Number.isSafeInteger(payload.executionGeneration) ||
    payload.executionGeneration < 1
  ) {
    return null;
  }
  return {
    sourceKey: payload.sourceKey,
    turnId: payload.turnId,
    userMessageId: payload.userMessageId,
    inferenceRunId: payload.inferenceRunId,
    executionGeneration: payload.executionGeneration,
    nextStreamIndex: 0,
    text: '',
    reasoning: '',
  };
}

function parseFinishMessage(
  value: unknown,
  sessionId: string,
): ConversationMessage | null {
  try {
    const parsed = parseConversationChangedEvent({
      protocolVersion: 2,
      sessionId,
      previousStateVersion: '0',
      stateVersion: '1',
      changes: [{ type: 'message.upsert', message: value }],
    });
    const change = parsed.changes[0];
    return change?.type === 'message.upsert' ? change.message : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function reconcileProvisionalSnapshot(
  provisional: ProvisionalConversationOutput | null,
  messages: readonly ConversationMessage[],
  turns: readonly ConversationTurn[],
): ProvisionalConversationOutput | null {
  if (provisional === null) return null;
  const turn = turns.find(
    (candidate) => candidate.turnId === provisional.turnId,
  );
  if (
    turn === undefined ||
    turn.status !== 'RUNNING' ||
    turn.userMessageId !== provisional.userMessageId ||
    turn.inferenceRunId !== provisional.inferenceRunId ||
    (turn.assistantMessageId !== null &&
      messages.some((message) => message.id === turn.assistantMessageId))
  ) {
    return null;
  }
  return provisional;
}

function sameExecution(
  left: ProvisionalConversationOutput,
  right: ProvisionalConversationOutput,
): boolean {
  return (
    left.sourceKey === right.sourceKey &&
    left.turnId === right.turnId &&
    left.userMessageId === right.userMessageId &&
    left.inferenceRunId === right.inferenceRunId &&
    left.executionGeneration === right.executionGeneration
  );
}

function sameCanonicalExecution(
  left: ProvisionalConversationOutput,
  right: ProvisionalConversationOutput,
): boolean {
  return (
    left.turnId === right.turnId &&
    left.userMessageId === right.userMessageId &&
    left.inferenceRunId === right.inferenceRunId
  );
}

function applyStreamToken(
  state: ConversationV2State,
  streamToken: string | undefined,
): ConversationV2State {
  return streamToken === undefined || streamToken === state.lastStreamToken
    ? state
    : { ...state, lastStreamToken: streamToken };
}

/**
 * The tool activity after a snapshot: its durable rows, live rows it does
 * not contain yet and, for an earlier session's rows the snapshot does not
 * cover (REG-3022 C3), what the state already held for them, with or
 * without a call id.
 */
function snapshotToolActivity(
  durable: readonly CloudCoreToolActivity[] | undefined,
  current: readonly CloudCoreToolActivity[],
  messages: readonly ConversationMessage[],
): readonly CloudCoreToolActivity[] {
  if (durable === undefined) return current;
  const merged = mergeDurableToolActivity(durable, current);
  const earlierSourceKeys = new Set(
    messages.flatMap((message) =>
      (message.historySegment ?? 0) < 0 && typeof message.sourceKey === 'string'
        ? [message.sourceKey]
        : [],
    ),
  );
  if (earlierSourceKeys.size === 0) return merged;
  const durableSourceKeys = new Set(
    durable.flatMap((entry) => {
      const sourceKey = toolActivitySourceKey(entry);
      return sourceKey === undefined ? [] : [sourceKey];
    }),
  );
  const kept = new Set(merged);
  const earlier = current.filter((entry) => {
    const sourceKey = toolActivitySourceKey(entry);
    return (
      !kept.has(entry) &&
      sourceKey !== undefined &&
      earlierSourceKeys.has(sourceKey) &&
      !durableSourceKeys.has(sourceKey)
    );
  });
  return earlier.length === 0 ? merged : [...merged, ...earlier];
}

function withSnapshotToolActivity(
  state: ConversationV2State,
  durable: readonly CloudCoreToolActivity[] | undefined,
  messages: readonly ConversationMessage[],
): ConversationV2State {
  const toolActivity = snapshotToolActivity(
    durable,
    state.toolActivity,
    messages,
  );
  return toolActivity === state.toolActivity
    ? state
    : { ...state, toolActivity };
}

/**
 * A conversation restored from the cache holds no tool activity (it is never
 * persisted), so an earlier session's rows it had paged in would show their
 * tool calls without details (REG-3022 C3). The first snapshot after the
 * restore drops those it does not cover; its own cursor pages them in
 * again, with their tools.
 */
function withoutUncoveredEarlierRows(
  state: ConversationV2State,
  snapshot: ConversationSnapshot,
): { readonly state: ConversationV2State; readonly dropped: boolean } {
  const coveredMessages = new Set(
    snapshot.messages.map((message) => message.id),
  );
  const coveredTurns = new Set(snapshot.turns.map((turn) => turn.turnId));
  const messages = state.messages.filter(
    (message) =>
      (message.historySegment ?? 0) === 0 || coveredMessages.has(message.id),
  );
  const turns = state.turns.filter(
    (turn) => (turn.historySegment ?? 0) === 0 || coveredTurns.has(turn.turnId),
  );
  const dropped =
    messages.length !== state.messages.length ||
    turns.length !== state.turns.length;
  return dropped
    ? { state: { ...state, messages, turns }, dropped }
    : { state, dropped };
}

/**
 * A fresh snapshot with history before it may not connect to the rows held:
 * a page the web core capped, or more new turns than one window. Its window
 * can start after every held row, or inside a held turn, whose earlier rows
 * the merge drops. Either way rows would be lost, since Load older places
 * only rows older than the oldest held. So the held rows go, and the
 * snapshot's own cursor pages them in again (CAN-6924).
 */
function withoutRowsBeforeWindow(
  pruned: { readonly state: ConversationV2State; readonly dropped: boolean },
  snapshot: ConversationSnapshot,
): { readonly state: ConversationV2State; readonly dropped: boolean } {
  return disconnectsFromWindow(pruned.state, snapshot)
    ? { state: { ...pruned.state, messages: [], turns: [] }, dropped: true }
    : pruned;
}

/**
 * Whether `held` rows lose some of themselves merged under `window`, which
 * has history before it: its window starts after them, or inside a held turn
 * whose earlier rows the merge drops. Shared with the persistence merge, which
 * then keeps the window's own cursor (CAN-6924).
 */
export function disconnectsFromWindow(
  held: ConversationV2State,
  window: {
    readonly messages: readonly ConversationMessage[];
    readonly turns: readonly ConversationTurn[];
    readonly hasMoreHistory: boolean;
  },
): boolean {
  const newest = held.messages.at(-1);
  const oldest = sortedMessages(window.messages)[0];
  if (!window.hasMoreHistory || newest === undefined || oldest === undefined)
    return false;
  const kept = new Set(
    mergeSnapshotHistory(held, window.messages, window.turns).messages.map(
      (message) => message.id,
    ),
  );
  // A dropped completed row the window lacks, even one newer than its
  // oldest (Load older keeps rows beside an open prompt), is lost too. A
  // pending turn's row may just be gone, as a cancelled prompt is.
  const pendingTurnIds = new Set(
    held.turns.filter(isPendingTurn).map((turn) => turn.turnId),
  );
  return (
    precedesMessage(newest, oldest) ||
    held.messages.some(
      (message) =>
        !kept.has(message.id) &&
        (precedesMessage(message, oldest) ||
          message.turnId === null ||
          !pendingTurnIds.has(message.turnId)),
    )
  );
}

function applyToolFrame(
  state: ConversationV2State,
  frame: ConversationStreamFrame & { event: 'tool.call' | 'tool.result' },
): ConversationV2State {
  const entry = liveToolActivity(
    frame.event,
    frame.payload,
    state.provisional?.sourceKey,
  );
  const next =
    entry === undefined
      ? state
      : {
          ...state,
          toolActivity: appendToolActivity(state.toolActivity, entry),
        };
  // Root Codex collaboration evidence also folds live, in stream order, so a
  // later durable read cannot reorder it behind newer task lifecycle.
  const agentTaskLive = applyAgentTaskFrame(
    next.agentTaskLive,
    null,
    parseWireFrame(frame.event, frame.payload),
    frame.streamToken,
    state.provisional?.sourceKey,
  );
  return applyStreamToken(
    agentTaskLive === null ? next : { ...next, agentTaskLive },
    frame.streamToken,
  );
}

function isToolFrame(
  frame: ConversationStreamFrame,
): frame is ConversationStreamFrame & { event: 'tool.call' | 'tool.result' } {
  return frame.event === 'tool.call' || frame.event === 'tool.result';
}

function applyStreamFrame(
  state: ConversationV2State,
  frame: ConversationStreamFrame,
): ConversationV2State {
  if (!sameBinding(state.binding, frame.binding)) return state;
  if (
    frame.event === 'message.start' &&
    isRecord(frame.payload) &&
    readWireTaskId(frame.payload) === undefined &&
    typeof frame.payload.turnId === 'string' &&
    typeof frame.payload.sourceKey === 'string'
  ) {
    const agentTaskLive = applyAgentTaskTurnIdentity(
      state.agentTaskLive,
      frame.payload.turnId,
      frame.payload.sourceKey,
    );
    if (agentTaskLive !== state.agentTaskLive)
      state = { ...state, agentTaskLive };
  }
  if (
    frame.changed === undefined &&
    readWireTaskId(frame.payload) !== undefined
  ) {
    const parsed = parseWireFrame(frame.event, frame.payload);
    const taskId = cloudWireFrameTaskId(parsed);
    const folded =
      taskId === undefined
        ? null
        : applyAgentTaskFrame(
            state.agentTaskLive,
            taskId,
            parsed,
            frame.streamToken,
          );
    return applyStreamToken(
      folded === null ? state : { ...state, agentTaskLive: folded },
      frame.streamToken,
    );
  }
  if (frame.changed === undefined && frame.event === 'task.upsert') {
    const parsed = parseWireFrame(frame.event, frame.payload);
    const folded =
      parsed.type === 'task.upsert'
        ? applyAgentTaskUpsert(
            state.agentTaskLive,
            parsed.task,
            parsed.sourceKey,
          )
        : null;
    return applyStreamToken(
      folded === null ? state : { ...state, agentTaskLive: folded },
      frame.streamToken,
    );
  }
  if (isToolFrame(frame)) return applyToolFrame(state, frame);
  if (frame.changed !== undefined) {
    const changed = reduceConversationV2(state, {
      type: 'changed.receive',
      binding: frame.binding,
      event: frame.changed,
    });
    return frame.streamToken === undefined
      ? changed
      : { ...changed, lastStreamToken: frame.streamToken };
  }
  const link = frameLink(frame.payload);
  if (link === null) {
    return frame.streamToken === undefined
      ? state
      : { ...state, lastStreamToken: frame.streamToken };
  }
  if (frame.event === 'message.start') {
    const turn = state.turns.find(
      (candidate) => candidate.turnId === link.turnId,
    );
    if (
      turn?.userMessageId !== link.userMessageId ||
      turn.inferenceRunId !== link.inferenceRunId ||
      turn.status !== 'RUNNING'
    ) {
      return state;
    }
    if (state.provisional !== null) {
      if (sameExecution(state.provisional, link)) {
        return applyStreamToken(state, frame.streamToken);
      }
      if (
        sameCanonicalExecution(state.provisional, link) &&
        link.executionGeneration <= state.provisional.executionGeneration
      ) {
        return applyStreamToken(state, frame.streamToken);
      }
    }
    return {
      ...state,
      provisional: link,
      lastStreamToken: frame.streamToken ?? state.lastStreamToken,
    };
  }
  let provisional = state.provisional;
  if (provisional === null) {
    const turn = state.turns.find(
      (candidate) => candidate.turnId === link.turnId,
    );
    if (
      (frame.event !== 'message.delta' &&
        frame.event !== 'message.reasoning' &&
        frame.event !== 'message.finish') ||
      turn?.userMessageId !== link.userMessageId ||
      turn.inferenceRunId !== link.inferenceRunId ||
      turn.status !== 'RUNNING'
    ) {
      return state;
    }
    provisional = link;
  }
  if (!sameExecution(provisional, link)) {
    return state;
  }
  if (!isRecord(frame.payload)) return state;
  const payload = frame.payload;
  if (frame.event === 'message.delta' || frame.event === 'message.reasoning') {
    const streamIndex = payload.streamIndex;
    if (
      typeof streamIndex !== 'number' ||
      !Number.isSafeInteger(streamIndex) ||
      streamIndex < provisional.nextStreamIndex
    ) {
      return state;
    }
    const field =
      frame.event === 'message.delta' ? 'textDelta' : 'reasoningDelta';
    const delta = payload[field];
    if (typeof delta !== 'string') return state;
    return {
      ...state,
      streamedAgentActivityTurnId:
        delta.trim().length > 0
          ? link.turnId
          : state.streamedAgentActivityTurnId,
      provisional: {
        ...provisional,
        nextStreamIndex: streamIndex + 1,
        ...(field === 'textDelta'
          ? { text: provisional.text + delta }
          : { reasoning: provisional.reasoning + delta }),
      },
      lastStreamToken: frame.streamToken ?? state.lastStreamToken,
    };
  }
  if (frame.event !== 'message.finish') return state;
  const assistantMessageId = payload.assistantMessageId;
  const message = parseFinishMessage(payload.message, state.binding.sessionId);
  if (typeof assistantMessageId !== 'string' || message === null) {
    return state;
  }
  const assistant = message;
  if (
    assistant.id !== assistantMessageId ||
    assistant.turnId !== link.turnId ||
    assistant.role !== 'ASSISTANT'
  ) {
    return state;
  }
  const messages = new Map(state.messages.map((value) => [value.id, value]));
  messages.set(assistant.id, assistant);
  return {
    ...state,
    messages: sortedMessages(messages.values()),
    provisional: null,
    lastStreamToken: frame.streamToken ?? state.lastStreamToken,
  };
}

export function initialConversationV2State(
  binding: ConversationBinding,
  options: ConversationV2InitialOptions = {},
): ConversationV2State {
  return {
    binding,
    status: 'empty',
    stateVersion: null,
    queuedEditHoldSupported: false,
    sessionStatus: 'UNKNOWN',
    messages: [],
    turns: [],
    toolActivity: [],
    agentTaskLive: EMPTY_AGENT_TASK_FOLD,
    sharedSince: undefined,
    actor: undefined,
    turnAuthors: {},
    autoRoutingByTurnId: {},
    pendingTurnCount: 0,
    hasMoreHistory: false,
    historyCursor: null,
    historySnapshotStateVersion: null,
    eventAfter: null,
    streamResume: null,
    lastStreamToken: null,
    attachment: 'detached',
    provisional: null,
    outbox: [],
    quarantinedLegacyDeliveries: [],
    recovery: null,
    continuation: null,
    recoveryBufferLimit:
      options.recoveryBufferLimit ?? DEFAULT_RECOVERY_BUFFER_LIMIT,
    snapshotError: null,
    persistenceError: null,
  };
}

export function reduceConversationV2(
  state: ConversationV2State,
  event: ConversationV2Event,
): ConversationV2State {
  const next = reduceConversationV2Event(state, event);
  if (
    event.type === 'stream.frame' &&
    event.frame.event === 'harness.warning' &&
    sameBinding(next.binding, event.frame.binding)
  ) {
    const warning = keptSettingsWarningOf(event.frame.payload);
    return warning === undefined
      ? next
      : withKeptSettingsWarnings(next, [warning]);
  }
  return next;
}

function reduceConversationV2Event(
  state: ConversationV2State,
  event: ConversationV2Event,
): ConversationV2State {
  if (state.status === 'revoked' && event.type !== 'binding.replace') {
    return state;
  }
  switch (event.type) {
    case 'editHold.unsupported':
      return sameBinding(state.binding, event.binding) &&
        (state.stateVersion === null ||
          compareDecimal(event.stateVersion, state.stateVersion) >= 0) &&
        (state.queuedEditHoldUnsupportedVersion === undefined ||
          compareDecimal(
            event.stateVersion,
            state.queuedEditHoldUnsupportedVersion,
          ) >= 0)
        ? {
            ...state,
            queuedEditHoldSupported: false,
            queuedEditHoldUnsupportedVersion: event.stateVersion,
          }
        : state;
    case 'snapshot.install': {
      if (
        !sameBinding(state.binding, event.binding) ||
        !matchesBoundPayload(event.binding, event.snapshot)
      ) {
        return state;
      }
      const nextSharedSince =
        event.snapshot.sharedSince === undefined
          ? state.sharedSince
          : event.snapshot.sharedSince;
      const nextActor = event.snapshot.actor ?? state.actor;
      const withUpdatedAccessMetadata = withAgentTasks(
        nextSharedSince === state.sharedSince &&
          sameActor(nextActor, state.actor)
          ? state
          : {
              ...state,
              sharedSince: nextSharedSince,
              actor: nextActor,
            },
        event.snapshot.tasks,
        event.snapshot.taskErrors,
      );
      const olderSnapshot =
        state.stateVersion !== null &&
        compareDecimal(event.snapshot.stateVersion, state.stateVersion) < 0;
      const supported =
        !olderSnapshot &&
        event.cached !== true &&
        event.snapshot.capabilities?.queuedEditHold === true &&
        (state.queuedEditHoldUnsupportedVersion === undefined ||
          compareDecimal(
            event.snapshot.stateVersion,
            state.queuedEditHoldUnsupportedVersion,
          ) > 0);
      const withCapability =
        !olderSnapshot &&
        event.cached !== true &&
        supported !== withUpdatedAccessMetadata.queuedEditHoldSupported
          ? { ...withUpdatedAccessMetadata, queuedEditHoldSupported: supported }
          : withUpdatedAccessMetadata;
      // Before buffered newer changes replay below, so theirs win.
      const withAccessMetadata = withHistoryCompleteness(
        !olderSnapshot && event.cached !== true
          ? withKeptSettingsWarnings(
              withSnapshotBackgroundWork(
                withWakeParked(withCapability, event.snapshot.wakeParked),
                event.snapshot,
              ),
              event.snapshot.keptSettingsWarnings,
            )
          : withCapability,
        event.snapshot,
        event.cached !== true && !olderSnapshot,
      );
      if (
        state.stateVersion !== null &&
        (olderSnapshot ||
          (event.snapshot.stateVersion === state.stateVersion &&
            state.status === 'ready' &&
            state.recovery === null))
      ) {
        const withHistory =
          !olderSnapshot && event.cached !== true
            ? withSameVersionSnapshotHistory(
                withAccessMetadata,
                event.snapshot,
                state.historyIncomplete === true,
              )
            : withAccessMetadata;
        return withSnapshotToolActivity(
          withHistory,
          event.snapshot.toolActivity,
          withHistory.messages,
        );
      }
      const uncovered =
        state.status === 'cached' && event.cached !== true
          ? withoutUncoveredEarlierRows(withAccessMetadata, event.snapshot)
          : { state: withAccessMetadata, dropped: false };
      const pruned = withoutRowsBeforeWindow(uncovered, event.snapshot);
      const buffered = state.recovery?.buffered.filter(
        (change) =>
          compareDecimal(change.stateVersion, event.snapshot.stateVersion) > 0,
      );
      const { messages, turns } = mergeSnapshotHistory(
        pruned.state,
        event.snapshot.messages,
        event.snapshot.turns,
      );
      const stateWithAccessMetadata = withSnapshotToolActivity(
        pruned.state,
        event.snapshot.toolActivity,
        messages,
      );
      // Rows dropped after a restore are paged in again from the snapshot's
      // own cursor.
      const preservesHistoryCursor =
        !pruned.dropped &&
        state.historySnapshotStateVersion === event.snapshot.stateVersion;
      let next = retireAcceptedDeliveries(
        {
          ...stateWithAccessMetadata,
          status:
            buffered && buffered.length > 0
              ? 'recovering'
              : event.cached
                ? 'cached'
                : 'ready',
          stateVersion: event.snapshot.stateVersion,
          sessionStatus: event.snapshot.sessionStatus,
          messages,
          turns,
          turnAuthors: event.snapshot.turnAuthors ?? state.turnAuthors,
          pendingTurnCount: event.snapshot.pendingTurnCount,
          historyIncomplete: stateWithAccessMetadata.historyIncomplete,
          hasMoreHistory: preservesHistoryCursor
            ? state.hasMoreHistory
            : event.snapshot.hasMoreHistory,
          historyCursor: preservesHistoryCursor
            ? state.historyCursor
            : event.snapshot.historyCursor,
          historySnapshotStateVersion: event.snapshot.stateVersion,
          eventAfter: event.snapshot.eventAfter,
          streamResume: event.snapshot.streamResume,
          lastStreamToken:
            event.lastStreamTokenAtRequest !== undefined &&
            state.lastStreamToken !== event.lastStreamTokenAtRequest
              ? state.lastStreamToken
              : null,
          // A tab that attaches mid-turn never sees the start; a turn waiting
          // on a question may stream no delta to carry the link instead.
          provisional:
            reconcileProvisionalSnapshot(state.provisional, messages, turns) ??
            reconcileProvisionalSnapshot(
              frameLink(event.snapshot.activeExecution),
              messages,
              turns,
            ),
          recovery:
            buffered && buffered.length > 0 && state.recovery
              ? { ...state.recovery, buffered }
              : null,
          snapshotError: null,
        },
        true,
      );
      const contiguous = next.recovery?.buffered.find(
        (change) => change.previousStateVersion === next.stateVersion,
      );
      if (contiguous !== undefined) {
        next = drainContiguous(next, contiguous, next.recovery);
      }
      return next;
    }
    case 'snapshot.failed':
      // A rejection for a request the stream already made obsolete must not
      // fence a healthy ready state out of future recovery.
      return sameBinding(state.binding, event.binding) &&
        (state.status !== 'ready' || state.recovery !== null)
        ? {
            ...state,
            snapshotError: {
              message: event.message,
              retryable: event.retryable,
            },
          }
        : state;
    case 'snapshot.retry':
      return sameBinding(state.binding, event.binding) &&
        state.snapshotError?.retryable === true
        ? { ...state, snapshotError: null }
        : state;
    case 'changed.receive': {
      if (
        !sameBinding(state.binding, event.binding) ||
        !matchesBoundPayload(event.binding, event.event)
      ) {
        return state;
      }
      if (state.stateVersion === null) return bufferGap(state, event.event);
      if (compareDecimal(event.event.stateVersion, state.stateVersion) <= 0) {
        return state;
      }
      return event.event.previousStateVersion === state.stateVersion
        ? drainContiguous(state, event.event, state.recovery)
        : bufferGap(state, event.event);
    }
    case 'tasks.reconciled':
      return sameBinding(state.binding, event.binding)
        ? withAgentTasks(state, event.tasks)
        : state;
    case 'history.install': {
      if (
        !sameBinding(state.binding, event.binding) ||
        !matchesBoundPayload(event.binding, event.page) ||
        event.page.snapshotStateVersion !== state.historySnapshotStateVersion
      ) {
        return state;
      }
      const withCompleteness = withHistoryCompleteness(state, event.page, true);
      const messages = new Map(
        withCompleteness.messages.map((message) => [message.id, message]),
      );
      const turns = new Map(state.turns.map((turn) => [turn.turnId, turn]));
      const excludedTurns = new Set(
        event.page.turns
          .filter(
            (turn) =>
              (turn.status === 'QUEUED' || turn.status === 'RUNNING') &&
              !turns.has(turn.turnId),
          )
          .map((turn) => turn.turnId),
      );
      // By id, whatever the open rows outside the window: a completed row
      // newer than an open prompt is still the page's to bring (CAN-6924).
      for (const message of event.page.messages) {
        if (
          !messages.has(message.id) &&
          (message.turnId === null || !excludedTurns.has(message.turnId))
        ) {
          messages.set(message.id, message);
        }
      }
      for (const turn of event.page.turns) {
        if (!turns.has(turn.turnId) && !excludedTurns.has(turn.turnId)) {
          turns.set(turn.turnId, turn);
        }
      }
      return retireAcceptedDeliveries({
        ...withAgentTasks(
          withCompleteness,
          event.page.tasks,
          event.page.taskErrors,
        ),
        messages: sortedMessages(messages.values()),
        turns: sortedTurns(turns.values()),
        // An earlier session's tools arrive with the first page into it
        // (REG-3022 C3); what the state holds already stays.
        toolActivity:
          event.page.toolActivity === undefined
            ? state.toolActivity
            : mergeHistoryToolActivity(
                state.toolActivity,
                event.page.toolActivity,
              ),
        hasMoreHistory: event.page.hasMoreHistory,
        historyCursor: event.page.historyCursor,
      });
    }
    case 'delivery.enqueue': {
      const creditRefusal = state.outbox.find(
        (entry) =>
          entry.status === 'failed' &&
          entry.lastErrorCode === 'INSUFFICIENT_CREDITS',
      );
      return event.clientRequestId !== event.input.clientRequestId ||
        state.outbox.some(
          (entry) => entry.clientRequestId === event.clientRequestId,
        ) ||
        acceptedRequestIds(state.messages, state.turns).has(
          event.clientRequestId,
        )
        ? state
        : {
            ...state,
            continuation:
              state.continuation?.status === 'failed'
                ? null
                : state.continuation,
            outbox: [
              ...state.outbox.map(requeueContinuationFailedDelivery),
              {
                clientRequestId: event.clientRequestId,
                input: event.input,
                status: creditRefusal === undefined ? 'queued' : 'failed',
                ...(creditRefusal === undefined
                  ? {}
                  : {
                      lastErrorCode: creditRefusal.lastErrorCode,
                      lastErrorStatus: creditRefusal.lastErrorStatus,
                      lastError: creditRefusal.lastError,
                    }),
                enqueuedAtMs: event.nowMs,
                attempts: 0,
              },
            ],
          };
    }
    case 'delivery.start':
      return {
        ...state,
        outbox: state.outbox.map((entry) =>
          entry.clientRequestId === event.clientRequestId &&
          entry.status === 'queued'
            ? {
                ...entry,
                status: 'posting',
                attempts: entry.attempts + 1,
                nextAttemptAtMs: undefined,
              }
            : entry,
        ),
      };
    case 'delivery.preflightAbandoned':
      return {
        ...state,
        outbox: state.outbox.map((entry) =>
          entry.clientRequestId === event.clientRequestId &&
          entry.status === 'posting'
            ? { ...entry, status: 'failed', lastError: event.message }
            : entry,
        ),
      };
    case 'delivery.cancelPreflight':
      return {
        ...state,
        outbox: state.outbox.filter(
          (entry) =>
            entry.clientRequestId !== event.clientRequestId ||
            entry.status !== 'posting',
        ),
      };
    case 'delivery.accepted': {
      if (
        !sameBinding(state.binding, event.binding) ||
        !matchesBoundPayload(event.binding, event.receipt)
      ) {
        return state;
      }
      if (
        event.receipt.turn.clientRequestId !== event.clientRequestId ||
        event.receipt.message.clientRequestId !== event.clientRequestId
      ) {
        return {
          ...state,
          outbox: state.outbox.map((entry) =>
            entry.clientRequestId === event.clientRequestId
              ? {
                  ...entry,
                  status: 'uncertain',
                  lastError: 'POST receipt did not match its request identity',
                }
              : entry,
          ),
        };
      }
      const autoRoutingByTurnId =
        event.receipt.autoRouting === undefined
          ? state.autoRoutingByTurnId
          : {
              ...state.autoRoutingByTurnId,
              [event.receipt.turn.turnId]: event.receipt.autoRouting,
            };
      const present = state.outbox.some(
        (entry) => entry.clientRequestId === event.clientRequestId,
      );
      if (!present) {
        return autoRoutingByTurnId === state.autoRoutingByTurnId
          ? state
          : { ...state, autoRoutingByTurnId };
      }
      if (
        event.observedMessageIds?.has(event.receipt.message.id) === true ||
        (state.historySnapshotStateVersion !== null &&
          compareDecimal(
            state.historySnapshotStateVersion,
            event.receipt.acceptedStateVersion,
          ) >= 0)
      ) {
        return {
          ...state,
          autoRoutingByTurnId,
          outbox: state.outbox.filter(
            (entry) => entry.clientRequestId !== event.clientRequestId,
          ),
        };
      }
      return {
        ...state,
        autoRoutingByTurnId,
        outbox: state.outbox.map((entry) =>
          entry.clientRequestId === event.clientRequestId
            ? {
                ...entry,
                status: 'accepted',
                acceptedStateVersion: event.receipt.acceptedStateVersion,
                acceptedTurnId: event.receipt.turn.turnId,
                acceptedMessageId: event.receipt.message.id,
                nextAttemptAtMs: undefined,
                lastError: undefined,
                lastErrorCode: undefined,
                lastErrorStatus: undefined,
              }
            : entry,
        ),
      };
    }
    case 'delivery.observed': {
      const outbox = state.outbox.filter(
        (entry) =>
          entry.status !== 'accepted' ||
          entry.acceptedMessageId === undefined ||
          !event.messageIds.has(entry.acceptedMessageId),
      );
      return outbox.length === state.outbox.length
        ? state
        : { ...state, outbox };
    }
    case 'delivery.failed': {
      if (
        !sameBinding(state.binding, event.binding) ||
        !state.outbox.some(
          (entry) => entry.clientRequestId === event.clientRequestId,
        )
      ) {
        return state;
      }
      return {
        ...state,
        outbox: state.outbox.map((entry) =>
          (entry.clientRequestId === event.clientRequestId &&
            entry.status !== 'accepted') ||
          // Clearing the refused head must not expose a sendable tail. Use the
          // existing failed-delivery hold; keep unattempted payloads editable.
          (event.code === 'INSUFFICIENT_CREDITS' &&
            !event.retryable &&
            !event.uncertain &&
            entry.status === 'queued' &&
            entry.attempts === 0)
            ? {
                ...entry,
                status: event.retryable
                  ? 'queued'
                  : event.uncertain
                    ? 'uncertain'
                    : 'failed',
                lastError: event.message,
                ...(event.retryable
                  ? {
                      nextAttemptAtMs:
                        (event.nowMs ?? 0) + (event.retryAfterMs ?? 1_000),
                    }
                  : { nextAttemptAtMs: undefined }),
                ...(event.code === undefined
                  ? { lastErrorCode: undefined }
                  : { lastErrorCode: event.code }),
                ...(event.status === undefined
                  ? { lastErrorStatus: undefined }
                  : { lastErrorStatus: event.status }),
              }
            : entry,
        ),
      };
    }
    case 'delivery.rebound':
      if (!sameBinding(state.binding, event.binding)) return state;
      return {
        ...state,
        outbox: state.outbox.map((entry) =>
          entry.clientRequestId === event.clientRequestId &&
          entry.status === 'posting'
            ? {
                ...entry,
                status: 'uncertain',
                nextAttemptAtMs: undefined,
                lastError: undefined,
                lastErrorCode: CONVERSATION_SESSION_REBOUND,
                lastErrorStatus: undefined,
              }
            : entry,
        ),
      };
    case 'delivery.rejectedTerminal': {
      if (
        !sameBinding(state.binding, event.binding) ||
        !state.outbox.some(
          (entry) => entry.clientRequestId === event.clientRequestId,
        )
      ) {
        return state;
      }
      return {
        ...state,
        // The next authoritative snapshot replaces this terminal placeholder.
        sessionStatus:
          state.sessionStatus === 'UNKNOWN' ||
          state.sessionStatus === 'QUEUED' ||
          state.sessionStatus === 'STARTING' ||
          state.sessionStatus === 'OPEN' ||
          state.sessionStatus === 'RUNNING' ||
          state.sessionStatus === 'WAITING_FOR_USER' ||
          state.sessionStatus === 'CONTINUE_REQUESTED' ||
          state.sessionStatus === 'CANCELLING'
            ? 'TIMED_OUT'
            : state.sessionStatus,
        outbox: state.outbox.map((entry) =>
          entry.clientRequestId === event.clientRequestId &&
          entry.status !== 'accepted'
            ? {
                ...(isContinuationFailedDelivery(entry)
                  ? requeueContinuationFailedDelivery(entry)
                  : entry),
                status: 'queued',
                nextAttemptAtMs: undefined,
              }
            : entry,
        ),
      };
    }
    case 'delivery.retry': {
      const retriesContinuation = state.outbox.some(
        (entry) =>
          entry.clientRequestId === event.clientRequestId &&
          isContinuationFailedDelivery(entry),
      );
      const retriesCredits = state.outbox.some(
        (entry) =>
          entry.clientRequestId === event.clientRequestId &&
          entry.status === 'failed' &&
          entry.lastErrorCode === 'INSUFFICIENT_CREDITS',
      );
      return {
        ...state,
        continuation:
          state.continuation?.status === 'failed' ? null : state.continuation,
        // Explicit tail Retry must release the refused head too, preserving FIFO.
        outbox: state.outbox.map((entry) =>
          (retriesContinuation && isContinuationFailedDelivery(entry)) ||
          (retriesCredits &&
            entry.status === 'failed' &&
            entry.lastErrorCode === 'INSUFFICIENT_CREDITS') ||
          (entry.clientRequestId === event.clientRequestId &&
            (entry.status === 'uncertain' || entry.status === 'failed'))
            ? {
                ...entry,
                status: 'queued',
                input:
                  entry.clientRequestId !== event.clientRequestId
                    ? entry.input
                    : entry.status === 'uncertain'
                      ? {
                          ...entry.input,
                          deliveryRetry: true,
                          retryUncertain: true,
                        }
                      : { ...entry.input, deliveryRetry: true },
                nextAttemptAtMs: undefined,
              }
            : entry,
        ),
      };
    }
    case 'delivery.retargetCreditHeld': {
      let changed = false;
      const outbox = state.outbox.map((entry) => {
        // Queued rows follow the chat's new model too. A row re-queued as
        // retryUncertain may already have reached the server, so its replay
        // keeps the model of the attempt that may have landed.
        if (
          entry.input.modelDefinitionId === event.modelDefinitionId ||
          entry.input.retryUncertain === true ||
          !(
            entry.status === 'queued' ||
            (entry.status === 'failed' &&
              entry.lastErrorCode === 'INSUFFICIENT_CREDITS')
          )
        )
          return entry;
        changed = true;
        return {
          ...entry,
          input: { ...entry.input, modelDefinitionId: event.modelDefinitionId },
        };
      });
      return changed ? { ...state, outbox } : state;
    }
    case 'delivery.edit':
      return {
        ...state,
        outbox: state.outbox.map((entry) =>
          entry.clientRequestId === event.clientRequestId &&
          isEditableDelivery(entry)
            ? { ...entry, input: { ...entry.input, content: event.content } }
            : entry,
        ),
      };
    case 'delivery.setEditHold': {
      const index = state.outbox.findIndex(
        (entry) => entry.clientRequestId === event.clientRequestId,
      );
      const entry = state.outbox[index];
      if (entry === undefined) return state;
      if (event.held) {
        if (entry.editHeld === true || !isEditableDelivery(entry)) return state;
      } else if (entry.editHeld !== true) {
        return state;
      }
      const outbox = [...state.outbox];
      outbox[index] = event.held
        ? { ...entry, editHeld: true }
        : withoutEditHold(entry);
      return { ...state, outbox };
    }
    case 'delivery.cancel':
      return {
        ...state,
        outbox: state.outbox.filter(
          (entry) =>
            entry.clientRequestId !== event.clientRequestId ||
            entry.status === 'posting' ||
            entry.status === 'accepted',
        ),
      };
    case 'delivery.reorder': {
      if (event.beforeClientRequestId === event.clientRequestId) return state;
      const index = state.outbox.findIndex(
        (entry) =>
          entry.clientRequestId === event.clientRequestId &&
          entry.status !== 'posting' &&
          entry.status !== 'accepted',
      );
      if (index < 0) return state;
      const outbox = [...state.outbox];
      const [entry] = outbox.splice(index, 1);
      const before =
        event.beforeClientRequestId === null
          ? -1
          : outbox.findIndex(
              (candidate) =>
                candidate.clientRequestId === event.beforeClientRequestId,
            );
      outbox.splice(before < 0 ? outbox.length : before, 0, entry);
      return { ...state, outbox };
    }
    case 'stream.frame':
      return applyStreamFrame(state, event.frame);
    case 'recovery.required':
      return sameBinding(state.binding, event.binding)
        ? {
            ...state,
            status: 'recovering',
            recovery: {
              generation: (state.recovery?.generation ?? 0) + 1,
              reason: 'server-required',
              buffered: state.recovery?.buffered ?? [],
            },
          }
        : state;
    case 'attachment.attaching':
      return sameBinding(state.binding, event.binding)
        ? { ...state, attachment: 'attaching' }
        : state;
    case 'attachment.attached':
      return sameBinding(state.binding, event.binding)
        ? { ...state, attachment: 'attached' }
        : state;
    case 'attachment.detached':
      return sameBinding(state.binding, event.binding)
        ? { ...state, attachment: 'detached', queuedEditHoldSupported: false }
        : state;
    case 'binding.revoked':
      return sameBinding(state.binding, event.binding)
        ? {
            ...state,
            status: 'revoked',
            queuedEditHoldSupported: false,
            attachment: 'detached',
            provisional: null,
            recovery: null,
            snapshotError: null,
            persistenceError: null,
          }
        : state;
    case 'continuation.start':
      return sameBinding(state.binding, event.binding) &&
        state.continuation === null
        ? {
            ...state,
            continuation: {
              sourceSessionId: event.sourceSessionId,
              status: 'in_flight',
            },
          }
        : state;
    case 'continuation.failed':
      if (
        sameBinding(state.binding, event.binding) &&
        state.continuation?.status === 'in_flight' &&
        event.retryAtMs !== undefined
      ) {
        return {
          ...state,
          continuation: null,
          outbox: state.outbox.map((entry) =>
            entry.status === 'queued'
              ? { ...entry, nextAttemptAtMs: event.retryAtMs }
              : entry,
          ),
        };
      }
      return sameBinding(state.binding, event.binding) &&
        state.continuation?.status === 'in_flight'
        ? {
            ...state,
            continuation: {
              ...state.continuation,
              status: 'failed',
            },
            outbox: state.outbox.map((entry) =>
              entry.status === 'queued'
                ? {
                    ...entry,
                    status: 'failed',
                    lastError: event.message,
                    lastErrorCode: 'continuation_failed',
                    nextAttemptAtMs: undefined,
                  }
                : entry,
            ),
          }
        : state;
    case 'binding.replace':
      return sameBinding(state.binding, event.binding)
        ? state
        : {
            ...initialConversationV2State(event.binding, {
              recoveryBufferLimit: state.recoveryBufferLimit,
            }),
            // Keep the same array when nothing changes so the store does not
            // treat an untouched outbox as a fresh edit.
            outbox: state.outbox.some(
              (entry) =>
                entry.status === 'posting' || entry.status === 'accepted',
            )
              ? state.outbox.map((entry) =>
                  entry.status === 'posting' || entry.status === 'accepted'
                    ? {
                        ...entry,
                        status: 'uncertain',
                        acceptedStateVersion: undefined,
                        acceptedTurnId: undefined,
                        acceptedMessageId: undefined,
                        lastError:
                          'Delivery outcome is uncertain after handover',
                      }
                    : entry,
                )
              : state.outbox,
            quarantinedLegacyDeliveries: [
              ...state.quarantinedLegacyDeliveries,
              ...(event.quarantinedLegacyDeliveries ?? []),
            ],
          };
    case 'persistence.failed':
      return { ...state, persistenceError: event.message };
  }
}
