import { applyBotSilentTurnStamp } from '@canopy/agent-transcript/lib/bot-silence';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import {
  applyClaudeTranscriptEvent,
  applyCodexTranscriptEvent,
} from '@/lib/transcript-parser';
export {
  pauseOpenTurnTimer,
  pauseTurnTimerBlock,
  resumePausedTurnTimer,
  resumeTurnTimerBlock,
} from '@/lib/transcript-parser';
import {
  attachAuthFailureToMessages,
  indexCodexAgentCallBlocks,
  shouldCloseToolUseMessage,
  type ChildToolLiveness,
} from '@canopy/agent-transcript';
import {
  AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
  CANOPY_AUTH_FAILURE_EVENT_TYPE,
  type CanopyAuthFailureEventData,
  type PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import { isCanopyAuthFailureEventData } from '@canopy/protocol/auth-recovery';
import type { ToolInterruptionReason } from '@canopy/protocol/remote-control/shell';
import { TOOL_SETTLEMENT_OUTPUT } from '@canopy/protocol/remote-control/shell';
import {
  persistedInterruptedSettlementTime,
  supersedeToolInterruptions,
} from '@canopy/agent-transcript/settlement';
import { isUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import { isGatewayOnlyModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import { normalizePersistedUsage } from '@canopy/desktop-shared/lib/chat-usage-normalization';
import type { ChatBlock, ChatMessage, ChatTab } from './types';
import { isRecord } from './utils';
import { nextMsgId } from './ids';
import { hasUnresolvedToolUse } from './messages';

export { hasUnresolvedToolUse } from './messages';

function getPersistedPromptMessages(
  data: Record<string, unknown>,
): PersistedChatMessage[] {
  const messages = data.canopy_persisted_messages;
  if (!Array.isArray(messages)) return [];
  return messages.filter(
    (message): message is PersistedChatMessage =>
      isRecord(message) &&
      typeof message.id === 'string' &&
      (message.role === 'user' ||
        message.role === 'assistant' ||
        message.role === 'system') &&
      typeof message.timestamp === 'number' &&
      Array.isArray(message.blocks),
  );
}

function withBotSilentTurnStamp(
  tab: ChatTab,
  data: Record<string, unknown>,
): ChatTab {
  const messages = applyBotSilentTurnStamp(tab.messages, data);
  return messages === tab.messages ? tab : { ...tab, messages };
}

function mergePersistedPromptMessages(
  messages: ChatMessage[],
  persistedMessages: PersistedChatMessage[],
): ChatMessage[] {
  if (persistedMessages.length === 0) return messages;
  const replacements = new Map(
    persistedMessages.map((message) => [message.id, message]),
  );
  const merged = messages.map(
    (message) => replacements.get(message.id) ?? message,
  );
  const existingIds = new Set(messages.map((message) => message.id));
  for (const message of persistedMessages) {
    if (!existingIds.has(message.id)) merged.push(message);
  }
  return merged;
}

export function isAuthFailureEventData(
  data: Record<string, unknown>,
): data is Record<string, unknown> & CanopyAuthFailureEventData {
  return isCanopyAuthFailureEventData(data);
}

export {
  attachAuthFailureToBlocks,
  attachAuthFailureToMessages,
} from '@canopy/agent-transcript';

export function applyTabEvent(
  tab: ChatTab,
  data: Record<string, unknown>,
): ChatTab {
  const type = typeof data.type === 'string' ? data.type : '';
  if (type === CANOPY_AUTH_FAILURE_EVENT_TYPE) {
    if (!isAuthFailureEventData(data)) return tab;
    const messages = attachAuthFailureToMessages(tab.messages, data);
    if (messages === tab.messages) return tab;
    return { ...tab, messages };
  }
  const now = Date.now();
  const routingStatus =
    type === AI_CREDITS_ROUTING_STATUS_EVENT_TYPE &&
    typeof data.active === 'boolean'
      ? data.active
      : undefined;
  const aiCreditsRouted =
    routingStatus ??
    tab.aiCreditsRouted ??
    (tab.aiCreditsRouting?.active === true ||
      (tab.model !== undefined && isGatewayOnlyModel(tab.model)));
  const tabWithRoutingState =
    routingStatus === undefined
      ? tab
      : {
          ...tab,
          aiCreditsRouted: routingStatus,
          accountProxyRouted: data.accountProxyRouted === true,
          usage: normalizePersistedUsage(
            tab.usage,
            tab.model,
            routingStatus,
            tab.executionHarness ??
              (tab.providerType === 'opencode' ? 'opencode' : undefined),
          ),
        };
  const persistedPromptMessages =
    type === 'canopy_user_prompt' ? getPersistedPromptMessages(data) : [];
  const tabWithPersistedPromptMessages =
    persistedPromptMessages.length > 0
      ? {
          ...tabWithRoutingState,
          messages: mergePersistedPromptMessages(
            tab.messages,
            persistedPromptMessages,
          ),
        }
      : tabWithRoutingState;

  if (type === 'codex') {
    const event = isRecord(data.event) ? data.event : null;
    if (!event) {
      return tab;
    }

    const reduced = applyCodexTranscriptEvent(
      tabWithPersistedPromptMessages,
      event,
      {
        now,
        createMessageId: nextMsgId,
        aiCreditsRouted,
        codexToolResults: 'preview',
        childToolLiveness: { kind: 'unknown' },
      },
    );
    return withBotSilentTurnStamp(
      reduced === tabWithPersistedPromptMessages
        ? tabWithPersistedPromptMessages
        : { ...tabWithPersistedPromptMessages, ...reduced },
      data,
    );
  }

  const reduced = applyClaudeTranscriptEvent(
    tabWithPersistedPromptMessages,
    data,
    {
      now,
      createMessageId: nextMsgId,
      aiCreditsRouted,
      childToolLiveness: { kind: 'unknown' },
    },
  );
  const applied = withBotSilentTurnStamp(
    reduced === tabWithPersistedPromptMessages
      ? tabWithPersistedPromptMessages
      : { ...tabWithPersistedPromptMessages, ...reduced },
    data,
  );
  const appliedWithForkContext =
    data.canopy_fork_model_context === 'fresh' && applied.forkedFrom
      ? {
          ...applied,
          forkedFrom: { ...applied.forkedFrom, modelContext: 'fresh' as const },
        }
      : applied;
  if (
    data.type === 'system' &&
    data.subtype === 'init' &&
    typeof data.session_id === 'string' &&
    appliedWithForkContext.providerType === 'codex' &&
    appliedWithForkContext.codexReconstructionSeedId
  ) {
    return {
      ...appliedWithForkContext,
      codexReconstructionSeedId: undefined,
    };
  }
  if (
    data.type === 'system' &&
    data.subtype === 'init' &&
    typeof data.session_id === 'string' &&
    data.session_id !== tab.sdkSessionId &&
    appliedWithForkContext.claudeForkSessionOnNextSend
  ) {
    return {
      ...appliedWithForkContext,
      claudeForkSessionOnNextSend: undefined,
      ...(appliedWithForkContext.forkedFrom?.resumePointRequired === true
        ? {
            forkedFrom: {
              ...appliedWithForkContext.forkedFrom,
              resumePointRequired: undefined,
            },
          }
        : {}),
    };
  }
  return appliedWithForkContext;
}

export function applyAppAdvisorMirrorNavEvent(
  tab: ChatTab,
  data: Record<string, unknown>,
): ChatTab {
  let status = tab.status;

  if (data.type === 'codex') {
    const event = isRecord(data.event) ? data.event : null;
    switch (event?.type) {
      case 'turn.started':
        status = 'streaming';
        break;
      case 'turn.completed':
        status = 'idle';
        break;
      case 'turn.failed':
      case 'error':
        status = 'error';
        break;
    }
  } else {
    switch (data.type) {
      case 'canopy_user_prompt':
      case 'assistant':
      case 'user':
        status = 'streaming';
        break;
      case 'result':
        status =
          data.is_error === true
            ? 'error'
            : data.canopy_session_continues === true
              ? 'streaming'
              : 'idle';
        break;
      case 'error':
        status = 'error';
        break;
    }
  }

  return applyAppAdvisorMirrorNavFields(tab, { ...tab, status });
}

export function applyAppAdvisorMirrorNavFields(
  tab: ChatTab,
  source: ChatTab,
): ChatTab {
  let changed = false;
  const next: ChatTab = { ...tab };

  if (next.status !== source.status) {
    next.status = source.status;
    changed = true;
  }

  if (next.description !== source.description) {
    if (source.description === undefined) {
      delete next.description;
    } else {
      next.description = source.description;
    }
    changed = true;
  }

  return changed ? next : tab;
}

export function createAppAdvisorMirrorTab(chatId: string): ChatTab {
  return {
    id: chatId,
    title: ORCHESTRATOR_LABEL,
    messages: [],
    status: 'idle',
    error: null,
    createdAt: new Date().toISOString(),
    queuedMessages: [],
    planMode: false,
    proposalMode: 'optional',
    thinkingLevel: 'high',
    modelConfig: { thinkingLevel: 'high', speed: 'standard', fastMode: false },
    fastModeExplicit: false,
  };
}

export function clearTerminalFields(
  tab: ChatTab,
  options: {
    isTerminal: boolean;
    stickyReview: boolean;
    planProposal: boolean;
  },
): ChatTab {
  if (!options.isTerminal) {
    return tab;
  }

  const shouldClearPendingPlanExit =
    !options.stickyReview && !options.planProposal;
  const nextPendingPlanExit = shouldClearPendingPlanExit
    ? undefined
    : tab.pendingPlanExit;

  if (
    tab.currentTodos === undefined &&
    tab.currentTaskTodos === undefined &&
    tab.pendingPlanExit === nextPendingPlanExit
  ) {
    return tab;
  }

  return {
    ...tab,
    pendingPlanExit: nextPendingPlanExit,
    currentTodos: undefined,
    currentTaskTodos: undefined,
  };
}

export function clearForcedQueueFields(
  tab: ChatTab,
  options: { isTerminal: boolean; isCancellationTerminal: boolean },
): ChatTab {
  if (!options.isTerminal || options.isCancellationTerminal) {
    return tab;
  }

  if (
    tab.forceQueuedMessageCancelPending === undefined &&
    tab.ignoreNextCancellationTerminal === undefined
  ) {
    return tab;
  }

  return {
    ...tab,
    forceQueuedMessageCancelPending: undefined,
    ignoreNextCancellationTerminal: undefined,
  };
}

export function completeTurnTimer(
  messages: ChatMessage[],
  completedAt: number = Date.now(),
): ChatMessage[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    const timerBlock = msg.blocks.find(
      (b): b is ChatBlock & { type: 'turn_timer' } => b.type === 'turn_timer',
    );
    if (timerBlock?.turnId !== undefined) return messages;
    if (
      timerBlock &&
      timerBlock.completedAt === null &&
      (timerBlock.pausedAt == null || timerBlock.resumedAt != null)
    ) {
      const updatedBlocks = msg.blocks.map((b) =>
        b.type === 'turn_timer' &&
        b.completedAt === null &&
        (b.pausedAt == null || b.resumedAt != null)
          ? { ...b, completedAt }
          : b,
      );
      const updated = [...messages];
      updated[i] = { ...msg, blocks: updatedBlocks };
      return updated;
    }
  }
  return messages;
}

export function closeOpenToolUseBlocks(
  messages: ChatMessage[],
  options: {
    liveness: ChildToolLiveness;
    codexRootThreadId?: string;
    output?: string;
    isError?: boolean;
    interruption?: ToolInterruptionReason;
    at?: number;
  },
): ChatMessage[] {
  messages = supersedeToolInterruptions(messages);
  const boundaries = messages.flatMap((message, index) =>
    index > 0 &&
    isUserTurnBoundary(message) &&
    !message.parentBlockId &&
    !message.parentToolUseId
      ? [index]
      : [],
  );
  if (boundaries.length) {
    let start = 0;
    let changed = false;
    const result: ChatMessage[] = [];
    for (const end of [...boundaries, messages.length]) {
      const turn = messages.slice(start, end);
      const closed = closeOpenToolUseBlocks(turn, options);
      changed ||= closed !== turn;
      result.push(...closed);
      start = end;
    }
    return changed ? result : messages;
  }
  const output = options.output ?? TOOL_SETTLEMENT_OUTPUT.stopped;
  const isError = options.isError ?? true;
  const interruption = {
    reason: options.interruption ?? 'unknown',
    at: options.at ?? Date.now(),
  };
  const agentCallBlocksById = indexCodexAgentCallBlocks(messages);
  const closeContext = {
    liveness: options.liveness,
    ...(options.codexRootThreadId !== undefined
      ? { codexRootThreadId: options.codexRootThreadId }
      : {}),
    agentCallBlocksById,
  };
  const messagesToClose = messages.filter((message) =>
    shouldCloseToolUseMessage(message, closeContext),
  );
  const toolResultIds = new Set<string>();
  const resultKey = (message: ChatMessage, id: string): string =>
    JSON.stringify([
      message.parentBlockId ?? message.parentToolUseId ?? '',
      message.codexThreadId ?? '',
      message.codexTurnId ?? '',
      id,
    ]);
  for (const msg of messages) {
    for (const block of msg.blocks) {
      if (block.type === 'tool_result') {
        toolResultIds.add(resultKey(msg, block.toolUseId));
      }
    }
  }

  const unmatchedByParent = new Map<
    string,
    {
      parentToolUseId?: string;
      parentBlockId?: string;
      codexThreadId?: string;
      codexTurnId?: string;
      blocks: ChatBlock[];
    }
  >();
  for (const msg of messagesToClose) {
    for (const block of msg.blocks) {
      if (block.type === 'codex_agent_call') {
        continue;
      }
      if (
        block.type === 'tool_use' &&
        !toolResultIds.has(resultKey(msg, block.toolUseId))
      ) {
        const key =
          `${msg.codexTurnId ?? ''}|` +
          (msg.parentBlockId !== undefined
            ? `block:${msg.parentBlockId}|tool:${msg.parentToolUseId ?? ''}|thread:${msg.codexThreadId ?? ''}`
            : `tool:${msg.parentToolUseId ?? ''}|thread:${msg.codexThreadId ?? ''}`);
        const entry = unmatchedByParent.get(key) ?? {
          ...(msg.parentToolUseId
            ? { parentToolUseId: msg.parentToolUseId }
            : {}),
          ...(msg.parentBlockId ? { parentBlockId: msg.parentBlockId } : {}),
          ...(msg.codexThreadId !== undefined
            ? { codexThreadId: msg.codexThreadId }
            : {}),
          ...(msg.codexTurnId !== undefined
            ? { codexTurnId: msg.codexTurnId }
            : {}),
          blocks: [],
        };
        entry.blocks.push({
          type: 'tool_result',
          toolUseId: block.toolUseId,
          toolName: block.toolName,
          output,
          isError,
          interruption,
        });
        unmatchedByParent.set(key, entry);
      }
    }
  }

  if (unmatchedByParent.size === 0) return messages;

  const result = [...messages];
  unmatchedByParent.forEach((entry) => {
    const syntheticMsg: ChatMessage = {
      id: nextMsgId(),
      role: 'system',
      blocks: entry.blocks,
      timestamp: interruption.at,
      ...(entry.parentToolUseId
        ? { parentToolUseId: entry.parentToolUseId }
        : {}),
      ...(entry.parentBlockId ? { parentBlockId: entry.parentBlockId } : {}),
      ...(entry.codexThreadId !== undefined
        ? { codexThreadId: entry.codexThreadId }
        : {}),
      ...(entry.codexTurnId !== undefined
        ? { codexTurnId: entry.codexTurnId }
        : {}),
    };
    result.push(syntheticMsg);
  });

  return result;
}

export function ensureForkSnapshotTurnTimer(
  messages: ChatMessage[],
): ChatMessage[] {
  let latestUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') {
      latestUserIndex = index;
      break;
    }
  }
  if (latestUserIndex < 0) {
    return messages;
  }

  const hasTurnTimerForLatestTurn = messages
    .slice(latestUserIndex + 1)
    .some((message) =>
      message.blocks.some((block) => block.type === 'turn_timer'),
    );
  if (hasTurnTimerForLatestTurn) {
    return messages;
  }

  const completedAt = Date.now();
  const latestUserMessage = messages[latestUserIndex];
  const startedAt =
    typeof latestUserMessage?.timestamp === 'number'
      ? latestUserMessage.timestamp
      : completedAt;
  return [
    ...messages,
    {
      id: nextMsgId(),
      role: 'system',
      timestamp: completedAt,
      blocks: [
        {
          type: 'turn_timer',
          startedAt,
          completedAt,
        },
      ],
    },
  ];
}

export function settleForkSnapshotMessages(
  messages: ChatMessage[],
): ChatMessage[] {
  return ensureForkSnapshotTurnTimer(
    closeOpenToolUseBlocks(
      closeOpenTurnTimers(messages, { closePaused: true }),
      {
        liveness: { kind: 'no-live-session' },
        output: TOOL_SETTLEMENT_OUTPUT.fork,
        isError: true,
        interruption: 'fork',
      },
    ),
  );
}

export function closeOpenTurnTimers(
  messages: ChatMessage[],
  options?: { closePaused?: boolean; at?: number },
): ChatMessage[] {
  let changed = false;
  const result = messages.map((msg) => {
    const hasOpen = msg.blocks.some(
      (b) =>
        b.type === 'turn_timer' &&
        b.completedAt === null &&
        (options?.closePaused || b.pausedAt == null || b.resumedAt != null),
    );
    if (!hasOpen) return msg;
    changed = true;
    return {
      ...msg,
      blocks: msg.blocks.map((b) => {
        if (b.type !== 'turn_timer' || b.completedAt !== null) {
          return b;
        }
        if (options?.at !== undefined) {
          const startedAt =
            typeof b.startedAt === 'number' &&
            Number.isFinite(b.startedAt) &&
            b.startedAt >= 0
              ? b.startedAt
              : options.at;
          const at = Math.max(options.at, startedAt);
          const elapsed = Math.max(0, at - startedAt);
          const accumulatedPause = b.accumulatedPausedDurationMs;
          const pausedAt = b.pausedAt;
          const paused =
            (typeof accumulatedPause === 'number' &&
            Number.isFinite(accumulatedPause)
              ? Math.max(0, accumulatedPause)
              : 0) +
            (typeof pausedAt === 'number' && Number.isFinite(pausedAt)
              ? Math.max(0, at - pausedAt)
              : 0);
          return {
            ...b,
            completedAt: at,
            ...(b.pausedAt !== undefined ? { pausedAt: null } : {}),
            ...(b.accumulatedPausedDurationMs !== undefined ||
            b.pausedAt != null
              ? {
                  accumulatedPausedDurationMs: Math.min(
                    elapsed,
                    Number.isFinite(paused) ? Math.max(0, paused) : 0,
                  ),
                }
              : {}),
          };
        }
        if (b.pausedAt != null && b.resumedAt == null) {
          return options?.closePaused ? { ...b, completedAt: b.pausedAt } : b;
        }
        const at = options?.at ?? Date.now();
        return { ...b, completedAt: Math.max(at, b.startedAt ?? at) };
      }),
    };
  });
  return changed ? result : messages;
}

export function settleRestoredInterruptedMessages(
  messages: ChatMessage[],
  detectedAt: number,
  options: { liveness: ChildToolLiveness; codexRootThreadId?: string },
): ChatMessage[] {
  let start = 0;
  let changed = false;
  const result: ChatMessage[] = [];
  for (let index = 1; index <= messages.length; index++) {
    const message = messages[index];
    if (
      index < messages.length &&
      (!isUserTurnBoundary(message) ||
        message.parentBlockId ||
        message.parentToolUseId)
    )
      continue;
    const turn = messages.slice(start, index);
    const at = persistedInterruptedSettlementTime(turn, detectedAt);
    const settled = closeOpenToolUseBlocks(
      closeOpenTurnTimers(turn, { at, closePaused: true }),
      { ...options, at, interruption: 'app_restart' },
    );
    changed ||= settled !== turn;
    result.push(...settled);
    start = index;
  }
  return changed ? result : messages;
}

export function hasOpenTurnTimer(messages: ChatMessage[]): boolean {
  for (const msg of messages) {
    for (const block of msg.blocks) {
      if (block.type === 'turn_timer' && block.completedAt === null) {
        if (block.pausedAt != null && block.resumedAt == null) {
          continue;
        }
        return true;
      }
    }
  }
  return false;
}

export function hasRecoverableStreamingState(messages: ChatMessage[]): boolean {
  return hasOpenTurnTimer(messages) || hasUnresolvedToolUse(messages);
}

export function hasPausedTurnTimer(messages: ChatMessage[]): boolean {
  return messages.some((message) =>
    message.blocks.some(
      (block) =>
        block.type === 'turn_timer' &&
        block.completedAt === null &&
        block.pausedAt != null &&
        block.resumedAt == null,
    ),
  );
}

export function isRestoreTerminalSessionEvent(lastEventType?: string): boolean {
  return (
    lastEventType === 'result' ||
    lastEventType === 'error' ||
    lastEventType === 'codex:turn.completed' ||
    lastEventType === 'codex:turn.failed'
  );
}
