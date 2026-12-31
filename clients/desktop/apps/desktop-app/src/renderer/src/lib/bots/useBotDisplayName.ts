import { useBotIdentity } from '@canopy/ui-shared';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';

/**
 * The name a workflow's Bot mode surfaces show for `botId` (CAN-10162 R5):
 * the Orchestrator's, a custom Bot's own, or "This Bot" while this window
 * can't name it.
 */
export function useBotDisplayName(botId: string): string {
  const identity = useBotIdentity(botId);
  const orchestratorName = useOrchestratorName();
  if (botId === APP_ADVISOR_BOT_ID) return orchestratorName;
  return identity?.name ?? 'This Bot';
}
