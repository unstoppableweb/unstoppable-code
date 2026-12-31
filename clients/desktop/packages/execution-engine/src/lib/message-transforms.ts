import { getJsonStringField } from '@canopy/agent-transcript/lib/message-transforms';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import type { PersistedChatMessage as ChatMessage } from '@canopy/agent-transcript/types';
import { isTurnTimerMessage } from './turn-utils';

export {
  mergeToolResults,
  shareDisplayMessages,
} from '@canopy/agent-transcript/lib/message-transforms';

function getSingleTextBlockText(message: ChatMessage): string | null {
  if (message.blocks.length !== 1) {
    return null;
  }
  const block = message.blocks[0];
  return block.type === 'text' ? block.text : null;
}

function isPromptEchoWhitespace(codeUnit: number): boolean {
  return (
    (codeUnit >= 0x0009 && codeUnit <= 0x000d) ||
    codeUnit === 0x0020 ||
    codeUnit === 0x00a0 ||
    codeUnit === 0x1680 ||
    (codeUnit >= 0x2000 && codeUnit <= 0x200a) ||
    codeUnit === 0x2028 ||
    codeUnit === 0x2029 ||
    codeUnit === 0x202f ||
    codeUnit === 0x205f ||
    codeUnit === 0x3000 ||
    codeUnit === 0xfeff
  );
}

function skipPromptEchoWhitespace(value: string, offset: number): number {
  while (
    offset < value.length &&
    isPromptEchoWhitespace(value.charCodeAt(offset))
  ) {
    offset += 1;
  }
  return offset;
}

function haveEquivalentPromptEchoText(left: string, right: string): boolean {
  let leftOffset = skipPromptEchoWhitespace(left, 0);
  let rightOffset = skipPromptEchoWhitespace(right, 0);

  while (leftOffset < left.length && rightOffset < right.length) {
    const leftWhitespace = isPromptEchoWhitespace(left.charCodeAt(leftOffset));
    const rightWhitespace = isPromptEchoWhitespace(
      right.charCodeAt(rightOffset),
    );
    if (leftWhitespace || rightWhitespace) {
      if (!leftWhitespace || !rightWhitespace) {
        return false;
      }
      leftOffset = skipPromptEchoWhitespace(left, leftOffset);
      rightOffset = skipPromptEchoWhitespace(right, rightOffset);
      continue;
    }
    if (left.charCodeAt(leftOffset) !== right.charCodeAt(rightOffset)) {
      return false;
    }
    leftOffset += 1;
    rightOffset += 1;
  }

  return (
    skipPromptEchoWhitespace(left, leftOffset) === left.length &&
    skipPromptEchoWhitespace(right, rightOffset) === right.length
  );
}

function isLikelyClaudeQueueEcho(
  messages: ChatMessage[],
  index: number,
): boolean {
  const message = messages[index];
  const nextMessage = messages[index + 1];
  if (
    !message ||
    !nextMessage ||
    message.role !== 'assistant' ||
    nextMessage.role !== 'user'
  ) {
    return false;
  }
  const messageText = getSingleTextBlockText(message);
  const nextText = getSingleTextBlockText(nextMessage);
  if (!messageText || !nextText) {
    return false;
  }
  return (
    Math.abs(nextMessage.timestamp - message.timestamp) <= 1_000 &&
    haveEquivalentPromptEchoText(messageText, nextText)
  );
}

function canonicalTimer(
  message: ChatMessage,
): { anchor: string | undefined; toolsLoaded: boolean } | null {
  const block = message.blocks[0];
  return block?.type === 'turn_timer' && block.turnId !== undefined
    ? {
        anchor: block.userMessageId,
        toolsLoaded: block.spawnedBy?.toolsLoaded === true,
      }
    : null;
}

function wakeCauseInTranscript(
  messages: readonly ChatMessage[],
  toolUseId: string,
): {
  taskLabel?: string;
  spawningUserMessageId?: string;
  spawningToolUseId?: string;
} {
  let prompt: string | undefined;
  for (const message of messages) {
    if (message.hidden) continue;
    if (isRootUserTurnBoundary(message)) prompt = message.id;
    for (const block of message.blocks) {
      if (block.type !== 'tool_use' || block.toolUseId !== toolUseId) continue;
      const taskLabel =
        getJsonStringField(block.input, 'description') ??
        getJsonStringField(block.input, 'command')?.split('\n')[0] ??
        getJsonStringField(block.input, 'prompt')?.split('\n')[0];
      return {
        ...(taskLabel ? { taskLabel: taskLabel.slice(0, 120) } : {}),
        ...(prompt === undefined ? {} : { spawningUserMessageId: prompt }),
        spawningToolUseId: toolUseId,
      };
    }
  }
  return {};
}

function wakeBoundaryMessage(
  timer: ChatMessage,
  messages: readonly ChatMessage[],
): ChatMessage | null {
  const block = timer.blocks[0];
  if (
    block?.type !== 'turn_timer' ||
    block.turnId === undefined ||
    block.spawnedBy === undefined
  )
    return null;
  const toolUseId = block.spawnedBy.toolUseId;
  const cause =
    toolUseId === undefined ? {} : wakeCauseInTranscript(messages, toolUseId);
  const prompt =
    block.spawnedBy.toolsLoaded &&
    cause.spawningUserMessageId === undefined &&
    block.userMessageId !== undefined
      ? { spawningUserMessageId: block.userMessageId }
      : {};
  return {
    id: `${timer.id}:wake`,
    role: 'system',
    timestamp: timer.timestamp,
    blocks: [
      {
        type: 'wake_boundary',
        turnId: block.turnId,
        ...cause,
        ...prompt,
        ...(block.spawnedBy.event ? { taskEvent: true } : {}),
        ...(block.spawnedBy.scheduled ? { scheduled: true } : {}),
        ...(block.spawnedBy.toolsLoaded ? { toolsLoaded: true } : {}),
        ...(block.spawnedBy.peerMessage ? { peerMessage: true } : {}),
      },
    ],
  };
}

function startsWake(
  message: ChatMessage,
  canonical: { anchor: string | undefined; toolsLoaded: boolean },
  turnIds: ReadonlySet<string>,
): boolean {
  const block = message.blocks[0];
  return (
    block?.type === 'turn_timer' &&
    block.spawnedBy !== undefined &&
    (canonical.anchor === undefined ||
      !turnIds.has(canonical.anchor) ||
      canonical.toolsLoaded)
  );
}

function isPeerMessageOnlyCause(message: ChatMessage): boolean {
  const block = message.blocks[0];
  if (block?.type !== 'turn_timer' || block.spawnedBy === undefined)
    return false;
  const { peerMessage, ...rest } = block.spawnedBy;
  return peerMessage === true && Object.keys(rest).length === 0;
}

export function reorderMessagesForDisplay(
  messages: ChatMessage[],
  options: {
    readonly indexOrder?: boolean;
    readonly compactedTurnIds?: ReadonlySet<string>;
  } = {},
): ChatMessage[] {
  const turnIds = new Set<string>();
  for (const message of messages) {
    if (!message.hidden && isRootUserTurnBoundary(message)) {
      turnIds.add(message.id);
    }
  }
  const anchoredTimers = new Map<string, ChatMessage[]>();
  const continuations = new Map<string, string>();
  const timerPositions = new Map<ChatMessage, number>();
  const keepsPeerWakeIn = (promptId: string | undefined): boolean =>
    options.indexOrder === true ||
    (promptId !== undefined &&
      options.compactedTurnIds?.has(promptId) === true);
  let wakeTurnId: string | undefined;
  let promptId: string | undefined;
  for (const [position, message] of messages.entries()) {
    if (message.hidden) continue;
    if (isRootUserTurnBoundary(message)) {
      wakeTurnId = undefined;
      promptId = message.id;
      continue;
    }
    if (!isTurnTimerMessage(message)) continue;
    timerPositions.set(message, position);
    const canonical = canonicalTimer(message);
    if (
      canonical !== null &&
      options.indexOrder !== true &&
      !(isPeerMessageOnlyCause(message) && keepsPeerWakeIn(promptId)) &&
      startsWake(message, canonical, turnIds)
    ) {
      wakeTurnId = `${message.id}:wake`;
    }
    const anchor = canonical?.anchor;
    if (anchor === undefined || !turnIds.has(anchor)) continue;
    if (canonical?.toolsLoaded) {
      continuations.set(anchor, `${message.id}:wake`);
      continue;
    }
    const owner = wakeTurnId ?? continuations.get(anchor) ?? anchor;
    anchoredTimers.set(owner, [...(anchoredTimers.get(owner) ?? []), message]);
  }

  const result: ChatMessage[] = [];
  let pendingTimer: ChatMessage | null = null;
  const pendingCanonicalTimers: ChatMessage[] = [];
  let currentTurnId: string | undefined;
  let currentPromptId: string | undefined;
  const flushTurn = (): void => {
    const anchored =
      currentTurnId === undefined
        ? []
        : (anchoredTimers.get(currentTurnId) ?? []);
    if (options.indexOrder === true) {
      if (pendingTimer) result.push(pendingTimer);
      pendingTimer = null;
      result.push(
        ...pendingCanonicalTimers.splice(0),
        ...[...anchored].reverse(),
      );
      return;
    }
    const timers = [
      ...(pendingTimer ? [pendingTimer] : []),
      ...pendingCanonicalTimers.splice(0),
      ...anchored,
    ];
    pendingTimer = null;
    const newestFirst = currentTurnId === undefined ? -1 : 1;
    result.push(
      ...timers.sort(
        (a, b) =>
          newestFirst *
          ((timerPositions.get(b) ?? 0) - (timerPositions.get(a) ?? 0)),
      ),
    );
  };

  for (let index = 0; index < messages.length; index += 1) {
    const msg = messages[index];
    if (!msg || msg.hidden) {
      continue;
    }

    if (isLikelyClaudeQueueEcho(messages, index)) {
      continue;
    }

    if (isTurnTimerMessage(msg)) {
      const canonical = canonicalTimer(msg);
      const indexIgnoresCause =
        isPeerMessageOnlyCause(msg) && keepsPeerWakeIn(currentPromptId);
      const wake =
        canonical !== null &&
        !indexIgnoresCause &&
        (canonical.anchor === undefined ||
          !turnIds.has(canonical.anchor) ||
          canonical.toolsLoaded)
          ? wakeBoundaryMessage(msg, messages)
          : null;
      if (wake !== null) {
        flushTurn();
        result.push(wake);
        currentTurnId = wake.id;
        anchoredTimers.set(wake.id, [
          msg,
          ...(anchoredTimers.get(wake.id) ?? []),
        ]);
      } else if (canonical === null) {
        pendingTimer = msg;
      } else if (
        canonical.anchor === undefined ||
        !turnIds.has(canonical.anchor)
      ) {
        pendingCanonicalTimers.push(msg);
      }
      continue;
    }

    if (isRootUserTurnBoundary(msg)) {
      flushTurn();
      currentTurnId = msg.id;
      currentPromptId = msg.id;
    }

    result.push(msg);
  }

  flushTurn();
  return result;
}
