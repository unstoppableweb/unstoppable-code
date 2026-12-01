import type { CloudCoreMessage } from '@/lib/cloud/core-wire';

/**
 * How canonical a message is: Core's message row carries its sequence and
 * turn, a copy built from a `message.finish` event carries neither.
 */
function messageRank(message: CloudCoreMessage): number {
  return (
    (message.sequence === undefined ? 0 : 2) +
    (message.turnId === undefined ? 0 : 1)
  );
}

/**
 * The copy of one message to keep, whatever order its pages arrive in: the
 * more canonical one, and of two alike the incoming (newer) one. The fold
 * orders by sequence, so a row must never give way to an event copy.
 */
export function preferredMessage(
  existing: CloudCoreMessage | undefined,
  incoming: CloudCoreMessage,
): CloudCoreMessage {
  return existing !== undefined && messageRank(existing) > messageRank(incoming)
    ? existing
    : incoming;
}
