import { isEgressHeldTriggerKind } from '@canopy/protocol/bots/bot-triggers';
import type { ChatSendMessageRequest, PersistedChatTab } from './types';

export function requestHoldsEgress(
  request: Pick<
    ChatSendMessageRequest,
    'watcherFired' | 'watcherPartSnapshots'
  >,
): boolean {
  return (
    isEgressHeldTriggerKind(request.watcherFired?.kind) ||
    (request.watcherPartSnapshots ?? []).some((part) =>
      isEgressHeldTriggerKind(part.kind),
    )
  );
}

export function inputRowsHoldEgress(
  tab: Pick<PersistedChatTab, 'inputDelivery'>,
): boolean {
  return (tab.inputDelivery?.rows ?? []).some((row) =>
    [row.payload, ...row.attempts.map((a) => a.payloadSnapshot)].some(
      (request) => request !== undefined && requestHoldsEgress(request),
    ),
  );
}
