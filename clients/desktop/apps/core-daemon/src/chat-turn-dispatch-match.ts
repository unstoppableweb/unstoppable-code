import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  WORKER_AGENT_HARNESSES,
  type CoreChatTurnLaunchIntent,
  type WorkerAgentHarness,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';

export type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];

export function harnessOf(tab: ChatTab): WorkerAgentHarness | null {
  const provider = tab.providerType;
  const harness = WORKER_AGENT_HARNESSES.find((known) => known === provider);
  if (!harness) return null;
  return tab.executionHarness === undefined || tab.executionHarness === harness
    ? harness
    : null;
}

/**
 * Whether a desktop dispatch names the turn this chat would launch: its
 * harness, and the model unless the dispatch names none.
 */
export function desktopDispatchMatches(
  tab: ChatTab | undefined,
  intent: CoreChatTurnLaunchIntent,
  named: Pick<WorkerAgentTurnRunParams, 'providerId' | 'model'>,
): boolean {
  return (
    tab !== undefined &&
    tab.kind !== 'file' &&
    harnessOf(tab) === named.providerId &&
    (named.model === null ||
      named.model === intent.model.selectedModelId?.trim())
  );
}
