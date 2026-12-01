import type { AgentTask } from './types';

/** Whether a turn record names its turn; desktop turns are named by a user message. */
export function hasTurnIdentity(
  turn: Readonly<Record<string, unknown>> | null,
): boolean {
  return (
    turn !== null &&
    ['userMessageId', 'turnId', 'id', 'sourceKey'].some(
      (key) => typeof turn[key] === 'string' && turn[key] !== '',
    )
  );
}

/** Whether a task's turn state lacks the turn's start time. */
export function lacksTurnStart(
  turn: Readonly<Record<string, unknown>> | null,
): boolean {
  return turn === null || typeof turn.startedAt !== 'string';
}

/**
 * Names a task's latest turn by the user message that opened it when the
 * task's own turn state does not name it. A turn already named by that same
 * message (for example by its end record) still takes the message's time.
 */
export function withLatestUserTurn(
  task: AgentTask,
  message: { messageId: string; startedAt: string | null } | undefined,
): AgentTask {
  if (message === undefined) return task;
  if (hasTurnIdentity(task.lastTurn)) {
    return task.lastTurn !== null &&
      task.lastTurn.userMessageId === message.messageId &&
      lacksTurnStart(task.lastTurn) &&
      message.startedAt !== null
      ? {
          ...task,
          lastTurn: { ...task.lastTurn, startedAt: message.startedAt },
        }
      : task;
  }
  return {
    ...task,
    lastTurn: {
      ...task.lastTurn,
      userMessageId: message.messageId,
      ...(message.startedAt === null ? {} : { startedAt: message.startedAt }),
    },
  };
}

type TurnMessage = {
  role: string;
  messageId: string;
  continuesTurn?: true;
  parts?: readonly { kind: string; data?: unknown }[];
};

/**
 * Whether a user message opens a turn. Folded steering and async answers
 * continue the current one; older desktops mark only steering, with a part.
 */
export function startsTurn(message: Omit<TurnMessage, 'messageId'>): boolean {
  return (
    message.role === 'user' &&
    message.continuesTurn !== true &&
    !(message.parts ?? []).some(
      (part) =>
        part.kind === 'steering' &&
        typeof part.data === 'object' &&
        part.data !== null &&
        'startsTurn' in part.data &&
        part.data.startsTurn === false,
    )
  );
}

/** Each message belongs to the turn its nearest earlier turn-opening message opened. */
export function assignMessageTurns(
  messages: readonly TurnMessage[],
  precedingUserMessageId: string | null,
): (string | null)[] {
  let turn = precedingUserMessageId;
  return messages.map((message) => {
    if (startsTurn(message)) turn = message.messageId;
    return turn;
  });
}
