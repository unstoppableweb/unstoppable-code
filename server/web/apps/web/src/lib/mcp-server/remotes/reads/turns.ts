import type { AgentTask } from './types';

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

export function lacksTurnStart(
  turn: Readonly<Record<string, unknown>> | null,
): boolean {
  return turn === null || typeof turn.startedAt !== 'string';
}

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
