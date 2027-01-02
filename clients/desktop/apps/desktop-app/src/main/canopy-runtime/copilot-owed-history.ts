import type { HostedTurnSettings } from './daemon-chat-hosted-turn-settings';

export function copilotHistoryNeedsApp(read: HostedTurnSettings): boolean {
  return (
    read.status === 'read' &&
    read.bringsCopilotHistory !== true &&
    (read.stored.providerSwitchSeedPending === true ||
      read.unreadable.includes('providerSwitchSeedPending'))
  );
}
