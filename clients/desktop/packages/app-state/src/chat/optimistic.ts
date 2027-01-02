import type {
  RemoteControlChatMessage,
  RemoteControlChatMessageAttachment,
} from '@canopy/protocol/remote-control/shell';

export const OPTIMISTIC_ID_PREFIX = 'optimistic-';

export const RECONCILE_SKEW_MS = 1000;

export function isOptimisticMessage(
  message: RemoteControlChatMessage,
): boolean {
  return message.messageId.startsWith(OPTIMISTIC_ID_PREFIX);
}

export function makeOptimisticUserMessage(args: {
  chatId: string;
  text: string;
  createdAtMs: number;
  localId?: string;
  attachments?: readonly RemoteControlChatMessageAttachment[];
}): RemoteControlChatMessage {
  const messageId =
    args.localId === undefined
      ? `${OPTIMISTIC_ID_PREFIX}${args.createdAtMs}-user`
      : args.localId.startsWith(OPTIMISTIC_ID_PREFIX)
        ? args.localId
        : `${OPTIMISTIC_ID_PREFIX}${args.localId}`;
  return {
    messageId,
    chatId: args.chatId,
    role: 'user',
    promptSource: 'human',
    status: 'complete',
    text: args.text,
    ...(args.attachments !== undefined && args.attachments.length > 0
      ? { attachments: [...args.attachments] }
      : {}),
    createdAtMs: args.createdAtMs,
  };
}

function supersedes(
  optimistic: RemoteControlChatMessage,
  authoritative: RemoteControlChatMessage,
): boolean {
  return (
    optimistic.role === authoritative.role &&
    optimistic.text === authoritative.text &&
    Math.abs(optimistic.createdAtMs - authoritative.createdAtMs) <=
      RECONCILE_SKEW_MS
  );
}

export function reconcileOptimistic(
  messages: readonly RemoteControlChatMessage[],
  authoritative: RemoteControlChatMessage,
): RemoteControlChatMessage[] {
  if (isOptimisticMessage(authoritative)) {
    return [...messages];
  }
  return messages.filter(
    (message) =>
      !isOptimisticMessage(message) || !supersedes(message, authoritative),
  );
}

export function hasAuthoritativeMatch(
  messages: readonly RemoteControlChatMessage[],
  candidate: RemoteControlChatMessage,
): boolean {
  return messages.some(
    (message) =>
      !isOptimisticMessage(message) && supersedes(candidate, message),
  );
}
