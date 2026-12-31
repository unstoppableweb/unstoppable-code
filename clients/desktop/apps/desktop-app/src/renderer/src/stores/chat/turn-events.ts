import type { WorktreeDiscovery } from '@canopy/desktop-shared/types';
import { CODEX_MISSING_ROLLOUT_ERROR_RE } from './constants';
import { isRecord } from './utils';
import type { ChatBlock, ChatMessage, ChatTab } from './types';

export function isCodexMissingRolloutResumeError(message: string): boolean {
  return CODEX_MISSING_ROLLOUT_ERROR_RE.test(message);
}

interface SlashCommandParsingOptions {
  readonly allowDollarTrigger?: boolean;
}

export function getLeadingSlashCommandName(
  text: string,
  options?: SlashCommandParsingOptions,
): string | null {
  const trimmed = text.trim();
  const match = options?.allowDollarTrigger
    ? trimmed.match(/^[/$](\S+)/)
    : trimmed.match(/^\/(\S+)/);
  return match?.[1] ?? null;
}

export function isKnownSlashCommand(
  text: string,
  discovery: WorktreeDiscovery | undefined,
  options?: SlashCommandParsingOptions,
): boolean {
  const slashCommandName = getLeadingSlashCommandName(text, options);
  if (!slashCommandName || !discovery) {
    return false;
  }

  return discovery.slashCommands.some(
    (command) =>
      command.name.replace(/^\/+/, '').toLowerCase() ===
      slashCommandName.toLowerCase(),
  );
}

export function shouldSuppressImplicitStaleSessionDetection(
  droppedMessageText: string,
  discovery: WorktreeDiscovery | undefined,
  options?: SlashCommandParsingOptions,
): boolean {
  const slashCommandName = getLeadingSlashCommandName(
    droppedMessageText,
    options,
  );
  if (!slashCommandName) {
    return false;
  }

  if (!discovery) {
    return false;
  }

  return isKnownSlashCommand(droppedMessageText, discovery, options) === false;
}

export function isNewResponseTurnEventData(
  data: Record<string, unknown>,
): boolean {
  if (data.type === 'codex') {
    const event = isRecord(data.event) ? data.event : null;
    if (!event) {
      return false;
    }
    const eventType = typeof event?.type === 'string' ? event.type : '';
    return (
      eventType !== 'turn.completed' &&
      eventType !== 'turn.failed' &&
      eventType !== 'error'
    );
  }

  return (
    data.type === 'assistant' ||
    data.type === 'user' ||
    data.type === 'canopy_user_prompt'
  );
}

export function hasExplicitSessionExpirySignal(
  data: Record<string, unknown>,
): boolean {
  const terminalMessage = getTerminalMessage(data);

  return /session (?:has )?expired|expired session/i.test(terminalMessage);
}

export function getTerminalMessage(data: Record<string, unknown>): string {
  if (typeof data.error === 'string') {
    return data.error;
  }
  if (typeof data.result === 'string') {
    return data.result;
  }
  return '';
}

export const USER_ABORT_TERMINAL_REASONS = [
  'aborted_streaming',
  'aborted_tools',
];

export function isUserCancellationTerminal(
  data: Record<string, unknown>,
): boolean {
  if (
    data.type === 'result' &&
    typeof data.terminal_reason === 'string' &&
    USER_ABORT_TERMINAL_REASONS.includes(data.terminal_reason)
  ) {
    return true;
  }
  const terminalMessage = getTerminalMessage(data).trim();
  return (
    /^(?:session aborted|turn cancelled|cancelled)$/i.test(terminalMessage) ||
    /aborted by user/i.test(terminalMessage)
  );
}

export function getEventTurnUserMessageId(
  data: Record<string, unknown>,
): string | undefined {
  return typeof data.canopy_turn_user_message_id === 'string'
    ? data.canopy_turn_user_message_id
    : undefined;
}

export function getOpenTurnUserMessageId(
  messages: ChatMessage[],
): string | undefined {
  for (
    let messageIndex = messages.length - 1;
    messageIndex >= 0;
    messageIndex -= 1
  ) {
    const message = messages[messageIndex];
    const hasOpenTimer = message.blocks.some(
      (block) =>
        block.type === 'turn_timer' &&
        block.completedAt === null &&
        (block.pausedAt == null || block.resumedAt != null),
    );
    if (!hasOpenTimer) {
      continue;
    }

    for (let userIndex = messageIndex - 1; userIndex >= 0; userIndex -= 1) {
      const userMessage = messages[userIndex];
      if (userMessage.role === 'user') {
        return userMessage.id;
      }
    }
    return undefined;
  }

  return undefined;
}

export function getLatestTurnUserMessageId(
  messages: ChatMessage[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user') {
      return message.id;
    }
  }

  return undefined;
}

export function hasUserMessageIdAfterOpenTurnTimer(
  messages: ChatMessage[],
  userMessageId: string,
): boolean {
  let foundOpenTurnTimer = false;
  for (const message of messages) {
    if (foundOpenTurnTimer) {
      if (message.role === 'user' && message.id === userMessageId) {
        return true;
      }
      continue;
    }

    foundOpenTurnTimer = message.blocks.some(
      (block) =>
        block.type === 'turn_timer' &&
        block.completedAt == null &&
        (block.pausedAt == null || block.resumedAt != null),
    );
  }

  return false;
}

export function isStaleTurnEvent(
  tab: ChatTab,
  data: Record<string, unknown>,
): boolean {
  const eventTurnUserMessageId = getEventTurnUserMessageId(data);
  if (!eventTurnUserMessageId) {
    return false;
  }
  const openTurnUserMessageId = getOpenTurnUserMessageId(tab.messages);
  if (openTurnUserMessageId !== undefined) {
    return (
      eventTurnUserMessageId !== openTurnUserMessageId &&
      !hasUserMessageIdAfterOpenTurnTimer(tab.messages, eventTurnUserMessageId)
    );
  }

  const latestTurnUserMessageId = getLatestTurnUserMessageId(tab.messages);
  return (
    latestTurnUserMessageId !== undefined &&
    eventTurnUserMessageId !== latestTurnUserMessageId
  );
}

export function isTurnPreludeEvent(data: Record<string, unknown>): boolean {
  return (
    data.type === 'canopy_user_prompt' || data.type === 'canopy_injected_prompt'
  );
}

export function isForcedQueuedMessageCleanupTerminal(
  data: Record<string, unknown>,
): boolean {
  if (isUserCancellationTerminal(data)) {
    return true;
  }

  return (
    data.type === 'result' &&
    data.canopy_session_continues !== true &&
    getTerminalMessage(data).trim().toLowerCase() === 'session ended'
  );
}

export function shouldIgnoreForcedQueuedMessageCleanupTerminal(
  tab: ChatTab,
  data: Record<string, unknown>,
): boolean {
  if (tab.ignoreNextCancellationTerminal !== true) {
    return false;
  }

  const eventTurnUserMessageId = getEventTurnUserMessageId(data);
  if (!eventTurnUserMessageId) {
    return true;
  }

  const openTurnUserMessageId = getOpenTurnUserMessageId(tab.messages);
  return (
    openTurnUserMessageId === undefined ||
    eventTurnUserMessageId !== openTurnUserMessageId
  );
}

export function hasSessionRestartAfterLastUser(
  messages: ChatMessage[],
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user') return false;
    if (message.blocks.some((block) => block.type === 'session_restart_info'))
      return true;
  }
  return false;
}

export function hasAssistantMessageAfterLastUser(
  messages: ChatMessage[],
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'assistant') {
      return true;
    }
    if (message.role === 'user') {
      return false;
    }
  }

  return false;
}

export function getLastCompletedTurnDuration(
  messages: ChatMessage[],
): number | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    for (
      let blockIndex = message.blocks.length - 1;
      blockIndex >= 0;
      blockIndex -= 1
    ) {
      const block = message.blocks[blockIndex];
      if (block.type !== 'turn_timer') {
        continue;
      }
      if (block.completedAt === null) {
        return null;
      }
      if (block.startedAt === undefined) {
        return null;
      }
      const pausedDurationMs = getTurnTimerPausedDurationMs(
        block,
        block.completedAt,
      );
      return Math.max(
        0,
        block.completedAt - block.startedAt - pausedDurationMs,
      );
    }
  }

  return null;
}

export function getTurnTimerPausedDurationMs(
  block: ChatBlock & { type: 'turn_timer' },
  endAt: number,
): number {
  const accumulated =
    typeof block.accumulatedPausedDurationMs === 'number'
      ? Math.max(0, block.accumulatedPausedDurationMs)
      : block.pausedAt != null && block.resumedAt != null
        ? Math.max(
            0,
            block.resumedAt - Math.max(block.startedAt ?? 0, block.pausedAt),
          )
        : 0;
  const activePause =
    block.pausedAt != null && block.resumedAt == null
      ? Math.max(0, endAt - Math.max(block.startedAt ?? 0, block.pausedAt))
      : 0;
  return accumulated + activePause;
}
