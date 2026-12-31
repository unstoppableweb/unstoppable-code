import { memo, useCallback, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { ConnectedDecisionChatCard } from '@canopy/ui-app/bots/decisions';
import { openAgentArtifactNavigation } from './agent-artifact-navigation';

export const BotDecisionChatCard = memo(function BotDecisionChatCard({
  decisionId,
}: {
  decisionId: string;
}): JSX.Element | null {
  const client = useOptionalCanopyClient();
  const bots = client?.capabilities.bots === true ? client.bots : undefined;
  const open = useCallback((): void => {
    void openAgentArtifactNavigation({ kind: 'bot_decision', decisionId });
  }, [decisionId]);
  return (
    <ConnectedDecisionChatCard
      bots={bots}
      decisionId={decisionId}
      onOpen={open}
    />
  );
});
