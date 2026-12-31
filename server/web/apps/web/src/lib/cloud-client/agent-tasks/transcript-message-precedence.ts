import type { CloudCoreMessage } from '@/lib/cloud/core-wire';

function messageRank(message: CloudCoreMessage): number {
  return (
    (message.sequence === undefined ? 0 : 2) +
    (message.turnId === undefined ? 0 : 1)
  );
}

export function preferredMessage(
  existing: CloudCoreMessage | undefined,
  incoming: CloudCoreMessage,
): CloudCoreMessage {
  return existing !== undefined && messageRank(existing) > messageRank(incoming)
    ? existing
    : incoming;
}
