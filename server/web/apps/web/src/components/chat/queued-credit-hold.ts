import type {
  RemoteControlQueuedMessage,
  RemoteControlSessionShellState,
} from '@canopy/protocol/remote-control/shell';
import { toCloudChatLocalId } from '@/lib/cloud-client/cloud-snapshot';

export interface QueuedCreditHold {
  readonly chatId: string;
}

const creditHoldSources = new WeakMap<
  RemoteControlQueuedMessage,
  RemoteControlQueuedMessage
>();

export function overlayQueuedCreditHolds<
  State extends Pick<RemoteControlSessionShellState, 'chatSummaries'>,
>(state: State, holds: readonly QueuedCreditHold[]): State {
  const heldChatIds = new Set(
    holds.map((hold) => toCloudChatLocalId(hold.chatId)),
  );
  let changed = false;
  const chatSummaries = state.chatSummaries.map((summary) => {
    if (!summary.queuedMessages?.length) return summary;
    const held = heldChatIds.has(summary.chatId);
    let queueChanged = false;
    const queuedMessages = summary.queuedMessages.map((row) => {
      const source = creditHoldSources.get(row) ?? row;
      let next = source;
      if (held && source.retryBlockedReason === undefined) {
        if (source !== row) return row;
        next = { ...source, retryBlockedReason: 'insufficient_credits' };
        creditHoldSources.set(next, source);
      }
      if (next !== row) queueChanged = true;
      return next;
    });
    if (!queueChanged) return summary;
    changed = true;
    return { ...summary, queuedMessages };
  });
  return changed ? { ...state, chatSummaries } : state;
}
