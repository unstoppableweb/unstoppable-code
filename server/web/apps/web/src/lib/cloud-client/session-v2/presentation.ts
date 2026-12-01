import {
  agentTaskFoldFromHistory,
  type AgentTaskFoldState,
} from '@/lib/cloud/agent-task-fold';
import type {
  ConversationActiveExecution,
  ConversationPresentationRouting,
  ConversationPresentationView,
  ConversationTranscriptRow,
  ResolvedConversationHostBinding,
} from '../conversation-host-binding';
import type { ConversationProjectedMessage } from '@canopy/app-core/conversation';
import {
  coreMessageToRemoteControlViews,
  toolActivityBySourceKey,
} from '../cloud-snapshot';
import {
  CLOUD_HISTORY_TOOLS_UNAVAILABLE_NOTICE,
  CLOUD_HISTORY_TRUNCATED_NOTICE,
  CLOUD_WORKTREE_SESSION_REBUILT_NOTICE,
  parseCoreMessage,
  type CloudCoreToolActivity,
} from '@/lib/cloud/core-wire';
import type {
  ConversationMessage,
  ConversationTurn,
} from '@/lib/cloud/conversation-v2-wire';
import type { ConversationV2State } from './types';
import {
  compareTurns,
  orderConversationMessages,
} from '@/lib/cloud/turn-order';
import { textOfConversationContent } from '@/lib/cloud/conversation-content';
import { withKeptSettingsNotices } from './kept-settings-warnings';

function resolvedBinding(
  state: ConversationV2State,
  routing: ConversationPresentationRouting,
): ResolvedConversationHostBinding {
  return {
    ...routing.identity,
    coreSessionId: state.binding.sessionId,
    protocolVersion: state.binding.protocolVersion,
    bindingGeneration: state.binding.bindingGeneration,
  };
}

function fallbackProjection(
  message: ConversationMessage,
  routing: ConversationPresentationRouting,
  author?: {
    readonly userId: string;
    readonly name: string;
    readonly image?: string;
  },
): ConversationProjectedMessage {
  return {
    scope: 'worktree',
    localChatId: routing.identity.localChatId,
    localMessageId:
      (message.role !== 'USER' || message.clientRequestId === undefined
        ? undefined
        : routing.userMessageIdFor?.(message.clientRequestId)) ?? message.id,
    canonicalMessageId: message.id,
    workspaceLocalId: routing.identity.workspaceLocalId,
    worktreeLocalId: routing.identity.worktreeLocalId,
    role: message.role === 'USER' ? 'user' : 'assistant',
    status: 'complete',
    content: textOfConversationContent(message.content),
    ...(message.clientRequestId === undefined
      ? {}
      : { clientRequestId: message.clientRequestId }),
    ...(author === undefined ? {} : { author }),
    ...(message.sourceKey ? { sourceKey: message.sourceKey } : {}),
    occurredAt: message.createdAt,
    turnId: message.turnId,
  };
}

interface ParsedConversationMessages {
  readonly byId: ReadonlyMap<string, CoreParseResult>;
  readonly toolActivityBySourceKey: ReadonlyMap<
    string,
    readonly CloudCoreToolActivity[]
  >;
}

type CoreParseResult = ReturnType<typeof parseCoreMessage>;

const parsedMessagesCache = new WeakMap<
  readonly ConversationMessage[],
  {
    readonly toolActivity: readonly CloudCoreToolActivity[];
    readonly parsed: ParsedConversationMessages;
  }
>();

/**
 * Parse every message once and bucket the tool activity by the turn that
 * produced it. Memoized on the two arrays because the store re-projects on
 * every streamed delta, which changes neither.
 */
function parseConversationMessages(
  messages: readonly ConversationMessage[],
  toolActivity: readonly CloudCoreToolActivity[],
): ParsedConversationMessages {
  const cached = parsedMessagesCache.get(messages);
  if (cached?.toolActivity === toolActivity) return cached.parsed;
  const byId = new Map(
    messages.map((message) => [message.id, parseCoreMessage(message)]),
  );
  const parsedMessages = [...byId.values()].flatMap((result) =>
    result.ok ? [result.value] : [],
  );
  const parsed: ParsedConversationMessages = {
    byId,
    toolActivityBySourceKey: toolActivityBySourceKey(
      toolActivity,
      parsedMessages,
    ),
  };
  parsedMessagesCache.set(messages, { toolActivity, parsed });
  return parsed;
}

const agentTaskFoldCache = new WeakMap<
  readonly ConversationMessage[],
  {
    live: AgentTaskFoldState;
    toolActivity: readonly CloudCoreToolActivity[];
    fold: AgentTaskFoldState;
  }
>();
function presentationAgentTaskFold(
  state: ConversationV2State,
): AgentTaskFoldState {
  const cached = agentTaskFoldCache.get(state.messages);
  if (
    cached?.live === state.agentTaskLive &&
    cached.toolActivity === state.toolActivity
  )
    return cached.fold;
  const parsed = parseConversationMessages(state.messages, state.toolActivity);
  const messages = [...parsed.byId.values()].flatMap((result) =>
    result.ok && result.value.taskId !== undefined ? [result.value] : [],
  );
  const fold = agentTaskFoldFromHistory({
    base: state.agentTaskLive,
    toolActivity: state.toolActivity,
    messages,
  });
  agentTaskFoldCache.set(state.messages, {
    live: state.agentTaskLive,
    toolActivity: state.toolActivity,
    fold,
  });
  return fold;
}
function isChildMessage(message: ConversationMessage): boolean {
  return (
    'taskId' in message &&
    typeof message.taskId === 'string' &&
    message.taskId.length > 0
  );
}

function projectMessage(
  message: ConversationMessage,
  routing: ConversationPresentationRouting,
  parsedMessages: ParsedConversationMessages,
  agentTasks: AgentTaskFoldState,
  author?: {
    readonly userId: string;
    readonly name: string;
    readonly image?: string;
  },
): ConversationTranscriptRow {
  const parsed =
    parsedMessages.byId.get(message.id) ?? parseCoreMessage(message);
  if (!parsed.ok) {
    return {
      canonical: message,
      projected: [fallbackProjection(message, routing, author)],
      projectionIssue: parsed.issue,
    };
  }
  const alias =
    message.role !== 'USER' || message.clientRequestId === undefined
      ? undefined
      : routing.userMessageIdFor?.(message.clientRequestId);
  const projected = coreMessageToRemoteControlViews(
    routing.identity.localChatId,
    parsed.value,
    {
      workspaceLocalId: routing.identity.workspaceLocalId,
      worktreeLocalId: routing.identity.worktreeLocalId,
    },
    parsed.value.role === 'ASSISTANT' && parsed.value.sourceKey !== undefined
      ? parsedMessages.toolActivityBySourceKey.get(parsed.value.sourceKey)
      : undefined,
    agentTasks,
  ).map(
    (view): ConversationProjectedMessage => ({
      ...view,
      localMessageId:
        alias === undefined
          ? view.localMessageId
          : view.localMessageId.replace(message.id, alias),
      canonicalMessageId: message.id,
      ...(message.clientRequestId === undefined
        ? {}
        : { clientRequestId: message.clientRequestId }),
      ...(author === undefined ? {} : { author }),
      turnId: message.turnId,
    }),
  );
  return { canonical: message, projected };
}

function activeExecutionOf(
  state: ConversationV2State,
): ConversationActiveExecution | null {
  const turn = state.turns.find((candidate) => candidate.status === 'RUNNING');
  if (turn === undefined) return null;
  const startedAtMs =
    turn.startedAt === undefined || turn.startedAt === null
      ? Number.NaN
      : Date.parse(turn.startedAt);
  return {
    turnId: turn.turnId,
    userMessageId: turn.userMessageId,
    assistantMessageId: turn.assistantMessageId,
    clientRequestId: turn.clientRequestId,
    inferenceRunId: turn.inferenceRunId,
    executionGeneration:
      state.provisional?.turnId === turn.turnId
        ? state.provisional.executionGeneration
        : null,
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
  };
}

function provisionalToolActivity(
  state: ConversationV2State,
): readonly CloudCoreToolActivity[] {
  const sourceKey = state.provisional?.sourceKey;
  if (sourceKey === undefined) return [];
  return state.toolActivity.filter((entry) => {
    const part = entry.kind === 'call' ? entry.call : entry.result;
    return part.sourceKey === sourceKey && part.taskId === undefined;
  });
}

function orderedMessages(
  state: ConversationV2State,
): readonly ConversationMessage[] {
  return orderConversationMessages(state.turns, state.messages);
}

function queuedMessages(state: ConversationV2State): ConversationMessage[] {
  const messagesById = new Map(
    state.messages.map((message) => [message.id, message]),
  );
  return [...state.turns]
    .sort(compareTurns)
    .filter((turn) => turn.status === 'QUEUED')
    .flatMap((turn) => {
      const message = messagesById.get(turn.userMessageId);
      return message?.role === 'USER' ? [message] : [];
    });
}

/**
 * The notices a chained transcript shows before `message` (REG-3022 C3):
 * where older messages are unavailable (the oldest row of a chain cut at its
 * bound), and where a worktree rebuild moved the chat onto a fresh session
 * (the first row of a newer session, in session order). Same copy as the v1
 * transcript.
 */
function noticesBefore(
  message: ConversationMessage,
  previous: ConversationMessage | undefined,
): readonly { readonly key: string; readonly text: string }[] {
  const notices: { readonly key: string; readonly text: string }[] = [];
  if (message.historyIncomplete === true) {
    notices.push({
      key: 'history-truncated',
      text: CLOUD_HISTORY_TRUNCATED_NOTICE,
    });
  }
  if (
    previous !== undefined &&
    (previous.historySegment ?? 0) < (message.historySegment ?? 0)
  ) {
    notices.push({
      key: 'worktree-session-rebuilt',
      text: CLOUD_WORKTREE_SESSION_REBUILT_NOTICE,
    });
  }
  return notices;
}

/** A notice row, rendered as the transcript's other harness notices are. */
function noticeView(
  message: ConversationMessage,
  routing: ConversationPresentationRouting,
  notice: { readonly key: string; readonly text: string },
  presentationOrder: number,
): ConversationProjectedMessage {
  const chatId = routing.identity.localChatId;
  const prefix = chatId.startsWith('cloud:') ? chatId : `cloud:${chatId}`;
  return {
    scope: 'worktree',
    localChatId: chatId,
    localMessageId: `${prefix}:harness-warning:${notice.key}:${message.id}`,
    canonicalMessageId: message.id,
    workspaceLocalId: routing.identity.workspaceLocalId,
    worktreeLocalId: routing.identity.worktreeLocalId,
    role: 'system',
    status: 'complete',
    content: notice.text,
    occurredAt: message.createdAt,
    turnId: null,
    presentationOrder,
  };
}

const WAKE_TURN_ORIGIN = 'task_notification';

function isWakeTurn(turn: ConversationTurn | undefined): boolean {
  return turn?.origin === WAKE_TURN_ORIGIN && turn.wake !== undefined;
}

function turnTimerStatus(
  state: ConversationV2State,
  turn: ConversationTurn,
): ConversationProjectedMessage['status'] {
  return turn.status === 'RUNNING'
    ? 'streaming'
    : turn.status === 'FAILED' && state.sessionStatus === 'FAILED'
      ? 'failed'
      : turn.status === 'CANCELLED'
        ? 'cancelled'
        : 'complete';
}

/**
 * A running turn read from the local cache may have ended since it was
 * saved, so its timer shows "Working" without a clock until the snapshot
 * confirms it (CAN-6092). The turn still counts as running.
 */
function cachedClockless(
  state: ConversationV2State,
  terminal: boolean,
  startedAtMs: number,
): { startedAt?: number } {
  return state.status === 'cached' && !terminal
    ? {}
    : { startedAt: startedAtMs };
}

/**
 * The timer's end reason. Core records a running turn the user stopped as
 * INTERRUPTED (CANCELLED is a queued turn that never ran), which desktop's
 * timer calls cancelled: "Stopped after …".
 */
function turnTimerEndReason(turn: ConversationTurn): {
  endReason?: 'failed' | 'cancelled';
} {
  if (turn.status === 'FAILED') return { endReason: 'failed' };
  return turn.status === 'CANCELLED' || turn.status === 'INTERRUPTED'
    ? { endReason: 'cancelled' }
    : {};
}

/**
 * What started a wake turn, in the canonical timer's terms: the first task it
 * answers and the call that spawned it, so the shared grouping heads the turn
 * with the task's label and links to the spawning prompt.
 */
function wakeSpawnedBy(
  turn: ConversationTurn,
  agentTasks: AgentTaskFoldState,
): Record<string, unknown> {
  const taskId = turn.wake?.taskIds[0];
  const task =
    taskId === undefined
      ? undefined
      : (agentTasks.tasks.get(taskId) ?? agentTasks.settled.get(taskId)?.task);
  return {
    ...(taskId === undefined ? {} : { taskId }),
    ...(task?.spawnToolCallId ? { toolUseId: task.spawnToolCallId } : {}),
    ...(turn.wake?.cause === 'event' ? { event: true } : {}),
    ...(turn.wake?.cause === 'scheduled' ? { scheduled: true } : {}),
  };
}

/**
 * The head row of a wake turn (agentic-core REG-3078): a canonical timer with
 * the wake's cause, which the shared grouping draws as `WakeTurnBoundary`.
 * Core anchors the turn on a SYSTEM notice; the timer takes its place, so the
 * notice never shows as a message. A turn that never started has no row.
 */
function wakeTimerView(
  state: ConversationV2State,
  routing: ConversationPresentationRouting,
  turn: ConversationTurn,
  anchor: ConversationMessage,
  agentTasks: AgentTaskFoldState,
  presentationOrder: number,
): ConversationProjectedMessage | undefined {
  const startedAtMs =
    typeof turn.startedAt === 'string' ? Date.parse(turn.startedAt) : NaN;
  if (!Number.isFinite(startedAtMs)) return undefined;
  const terminal = turn.status !== 'RUNNING';
  const completedAtMs =
    typeof turn.completedAt === 'string' ? Date.parse(turn.completedAt) : NaN;
  return {
    scope: 'worktree',
    localChatId: routing.identity.localChatId,
    localMessageId: `${turn.userMessageId}:turn-timer`,
    canonicalMessageId: anchor.id,
    workspaceLocalId: routing.identity.workspaceLocalId,
    worktreeLocalId: routing.identity.worktreeLocalId,
    role: 'system',
    status: turnTimerStatus(state, turn),
    content: '',
    clientRequestId: turn.clientRequestId,
    occurredAt: turn.startedAt ?? anchor.createdAt,
    turnId: turn.turnId,
    presentationOrder,
    parts: [
      {
        kind: 'turn_timer',
        data: {
          turnId: turn.turnId,
          spawnedBy: wakeSpawnedBy(turn, agentTasks),
          ...cachedClockless(state, terminal, startedAtMs),
          pausedAt: null,
          resumedAt: null,
          accumulatedPausedDurationMs: 0,
          completedAt: terminal
            ? Number.isFinite(completedAtMs)
              ? completedAtMs
              : startedAtMs
            : null,
          ...turnTimerEndReason(turn),
          ...state.autoRoutingByTurnId[turn.turnId],
        },
      },
    ],
  };
}

function projectTranscript(
  state: ConversationV2State,
  routing: ConversationPresentationRouting,
): ConversationTranscriptRow[] {
  const turnsById = new Map(state.turns.map((turn) => [turn.turnId, turn]));
  const turnsWithReply = new Set(
    state.messages
      .filter(
        (message) =>
          !isChildMessage(message) &&
          message.role !== 'USER' &&
          message.turnId !== null,
      )
      .map((message) => message.turnId),
  );
  const ordered = orderedMessages(state).filter(
    (message) => !isChildMessage(message),
  );
  const agentTasks = presentationAgentTaskFold(state);
  if (
    state.historyIncomplete === true &&
    !ordered.some((message) => message.historyIncomplete === true)
  ) {
    const first = ordered[0];
    if (first !== undefined) {
      ordered[0] = { ...first, historyIncomplete: true };
    } else {
      // A presentation-only notice uses the existing system-row renderer;
      // it is never persisted as a Core message or used for a cursor.
      const notice: ConversationMessage = {
        id: 'canopy:history-incomplete',
        seq: 0,
        role: 'SYSTEM',
        content: '',
        turnId: null,
        createdAt: '1970-01-01T00:00:00.000Z',
        updatedAt: '1970-01-01T00:00:00.000Z',
      };
      return [
        {
          canonical: notice,
          projected: [
            noticeView(
              notice,
              routing,
              {
                key: 'history-truncated',
                text: CLOUD_HISTORY_TRUNCATED_NOTICE,
              },
              0,
            ),
          ],
        },
      ];
    }
  }
  const parsedMessages = parseConversationMessages(
    state.messages,
    state.toolActivity,
  );
  const lastMessageIdByTurn = new Map<string, string>();
  for (const message of ordered) {
    if (message.turnId !== null) {
      lastMessageIdByTurn.set(message.turnId, message.id);
    }
  }
  let presentationOrder = 0;
  const headedWakeTurns = new Set<string>();
  return ordered.map((message, index) => {
    // Ordered before the message's own views but kept after them in the
    // row, so its first view stays the message itself.
    const leading = noticesBefore(message, ordered[index - 1]).map((notice) =>
      noticeView(message, routing, notice, presentationOrder++),
    );
    const turn =
      message.turnId === null ? undefined : turnsById.get(message.turnId);
    const wakeTurn = isWakeTurn(turn) ? turn : undefined;
    let wakeHead: ConversationProjectedMessage | undefined;
    if (wakeTurn !== undefined && !headedWakeTurns.has(wakeTurn.turnId)) {
      headedWakeTurns.add(wakeTurn.turnId);
      wakeHead = wakeTimerView(
        state,
        routing,
        wakeTurn,
        message,
        agentTasks,
        presentationOrder++,
      );
    }
    if (
      wakeTurn !== undefined &&
      message.id === wakeTurn.userMessageId &&
      message.role === 'SYSTEM'
    ) {
      return {
        canonical: message,
        projected: [...(wakeHead === undefined ? [] : [wakeHead]), ...leading],
      };
    }
    const row = projectMessage(
      message,
      routing,
      parsedMessages,
      agentTasks,
      message.clientRequestId === undefined
        ? undefined
        : state.turnAuthors?.[message.clientRequestId],
    );
    // Only a turn that never produced a reply reads as cancelled. A turn
    // stopped mid-stream keeps its partial answer, so labelling its prompt
    // would claim it never ran.
    const isCancelledPrompt =
      message.role === 'USER' &&
      turn?.status === 'CANCELLED' &&
      turn.userMessageId === message.id &&
      !turnsWithReply.has(turn.turnId);
    const metadata = message.providerMetadata;
    const harness =
      typeof metadata === 'object' && metadata !== null && 'harness' in metadata
        ? metadata.harness
        : undefined;
    const failureCode =
      typeof harness === 'object' &&
      harness !== null &&
      'failureCode' in harness
        ? harness.failureCode
        : undefined;
    // Core marks its canned failure reply explicitly; its text is not model work.
    const noBillingFailure =
      message.role === 'ASSISTANT' &&
      state.streamedAgentActivityTurnId !== message.turnId &&
      (failureCode === 'HARNESS_GATEWAY_NO_BILLING_SOURCE' ||
        failureCode === 'no_billing_source');
    const refusedUserMessageId =
      turn === undefined
        ? undefined
        : (routing.userMessageIdFor?.(turn.clientRequestId) ??
          turn.userMessageId);
    const projected = [
      ...(wakeHead === undefined ? [] : [wakeHead]),
      ...row.projected.map(
        (view): ConversationProjectedMessage => ({
          ...view,
          ...(noBillingFailure &&
          refusedUserMessageId !== undefined &&
          view.role === 'assistant'
            ? {
                parts: [
                  ...(view.parts ?? []),
                  {
                    kind: 'text',
                    data: {
                      text: '',
                      composerRefusal: {
                        code: 'no_billing_source',
                        userMessageId: refusedUserMessageId,
                      },
                      errorText: view.content,
                    },
                  },
                ],
              }
            : {}),
          ...(isCancelledPrompt ? { status: 'cancelled' as const } : {}),
          presentationOrder: presentationOrder++,
        }),
      ),
    ];
    if (
      turn !== undefined &&
      wakeTurn === undefined &&
      turn.status !== 'QUEUED' &&
      lastMessageIdByTurn.get(turn.turnId) === message.id
    ) {
      const startedAt = turn.startedAt;
      const startedAtMs =
        typeof startedAt === 'string' ? Date.parse(startedAt) : Number.NaN;
      const terminal = turn.status !== 'RUNNING';
      const completedAtMs =
        turn.completedAt === undefined || turn.completedAt === null
          ? Number.NaN
          : Date.parse(turn.completedAt);
      // Core timestamps are authoritative; incomplete terminal timing is omitted.
      if (
        typeof startedAt === 'string' &&
        Number.isFinite(startedAtMs) &&
        (!terminal || Number.isFinite(completedAtMs))
      ) {
        projected.push({
          scope: 'worktree',
          localChatId: routing.identity.localChatId,
          localMessageId: `${
            routing.userMessageIdFor?.(turn.clientRequestId) ??
            turn.userMessageId
          }:turn-timer`,
          canonicalMessageId: message.id,
          workspaceLocalId: routing.identity.workspaceLocalId,
          worktreeLocalId: routing.identity.worktreeLocalId,
          role: 'system',
          status: turnTimerStatus(state, turn),
          content: '',
          clientRequestId: turn.clientRequestId,
          occurredAt: startedAt,
          turnId: turn.turnId,
          presentationOrder: presentationOrder++,
          parts: [
            {
              kind: 'turn_timer',
              data: {
                ...cachedClockless(state, terminal, startedAtMs),
                pausedAt: null,
                resumedAt: null,
                accumulatedPausedDurationMs: 0,
                completedAt: terminal ? completedAtMs : null,
                ...turnTimerEndReason(turn),
                ...state.autoRoutingByTurnId[turn.turnId],
              },
            },
          ],
        });
      }
    }
    // After an earlier session's newest row whose tool details did not load.
    const trailing =
      message.historyToolActivityIncomplete === true
        ? [
            noticeView(
              message,
              routing,
              {
                key: 'history-tools-unavailable',
                text: CLOUD_HISTORY_TOOLS_UNAVAILABLE_NOTICE,
              },
              presentationOrder++,
            ),
          ]
        : [];
    return {
      ...row,
      projected: [...projected, ...leading, ...trailing],
    };
  });
}

export function projectConversationV2Presentation(
  state: ConversationV2State,
  routing: ConversationPresentationRouting,
): ConversationPresentationView {
  const activeExecution = activeExecutionOf(state);
  return {
    agentTasks: presentationAgentTaskFold(state),
    ...(state.wakeParked === undefined ? {} : { wakeParked: state.wakeParked }),
    hostStatus: state.status === 'revoked' ? 'revoked' : 'ready',
    binding: resolvedBinding(state, routing),
    stateVersion: state.stateVersion,
    sessionStatus: state.sessionStatus,
    queuedEditHoldSupported:
      state.status === 'ready' && state.queuedEditHoldSupported,
    ...(state.backgroundWork === undefined
      ? {}
      : { backgroundWork: state.backgroundWork }),
    sharedSince: state.sharedSince,
    actor: state.actor,
    transcript: withKeptSettingsNotices(
      projectTranscript(state, routing),
      state,
      routing,
    ),
    provisional: state.provisional,
    provisionalToolActivity: provisionalToolActivity(state),
    activeExecution,
    running: activeExecution !== null,
    localDeliveries: state.outbox,
    acceptedQueuedTurns: state.turns.filter((turn) => turn.status === 'QUEUED'),
    queuedMessages: queuedMessages(state),
    quarantinedLegacyDeliveries: state.quarantinedLegacyDeliveries,
    recovery: state.recovery,
    snapshotError: state.snapshotError,
    persistenceError: state.persistenceError,
    attachment: state.attachment,
    hasMoreHistory: state.hasMoreHistory,
    historyCursor: state.historyCursor,
    draft: routing.draft,
    error: null,
  };
}
