import { useBotIdentity } from '@canopy/ui-shared';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';

export function useBotDisplayName(botId: string): string {
  const identity = useBotIdentity(botId);
  const orchestratorName = useOrchestratorName();
  if (botId === APP_ADVISOR_BOT_ID) return orchestratorName;
  return identity?.name ?? 'This Bot';
}
