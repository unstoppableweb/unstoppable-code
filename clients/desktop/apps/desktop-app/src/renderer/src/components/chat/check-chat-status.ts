import type { StuckAgentCheckResult } from '@canopy/ui-shared/components';
import type { CanonicalTurnConfirmation } from '@/stores/chat/turn-confirmation';

export async function checkChatStatus({
  confirmTurn,
  verifyStreamingTabs,
}: {
  confirmTurn: () => Promise<CanonicalTurnConfirmation>;
  verifyStreamingTabs: () => Promise<void>;
}): Promise<StuckAgentCheckResult> {
  const { state } = await confirmTurn();
  if (state === 'active') return 'running';
  if (state === 'inactive') {
    await verifyStreamingTabs().catch(() => undefined);
    return 'settled';
  }
  throw new Error('Canonical runtime could not be read for this chat.');
}
