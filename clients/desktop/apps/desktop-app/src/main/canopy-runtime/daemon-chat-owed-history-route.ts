import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type {
  CoreChatTurnOwedHistoryClearParams,
  CoreChatTurnOwedHistoryClearResult,
  CoreChatTurnOwedHistoryRenderParams,
  CoreChatTurnOwedHistoryRenderResult,
} from '@canopy/protocol/canopy-core';
import { mainHostedServesOwedHistory } from './daemon-chat-provider-event-route';
import { isChatTabFieldRead } from './daemon-chat-tab-fields';

export interface MainHostedOwedHistoryClient {
  render(
    params: CoreChatTurnOwedHistoryRenderParams,
  ): Promise<CoreChatTurnOwedHistoryRenderResult>;
  clear(
    params: CoreChatTurnOwedHistoryClearParams,
  ): Promise<CoreChatTurnOwedHistoryClearResult>;
}

const NOT_CARRIED =
  "This chat's earlier messages cannot be carried into a new session yet.";

export function admitOwedHistory(tab: PersistedChatTab | undefined): void {
  if (
    !tab ||
    !isChatTabFieldRead(tab, 'providerSwitchSeedPending') ||
    tab.providerSwitchSeedPending !== true
  )
    return;
  if (!mainHostedServesOwedHistory())
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: NOT_CARRIED,
      details: { reason: 'history_owed' },
      retry: { kind: 'never' },
    });
  tab.providerSwitchSeedPending = false;
}
