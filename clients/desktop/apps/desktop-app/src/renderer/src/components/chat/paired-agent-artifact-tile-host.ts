import { isPortableAgentArtifactTarget } from '@canopy/protocol/agent-artifacts';
import type { AgentArtifactTileHost } from '@canopy/ui-app/agent-activity';
import { openAgentArtifactNavigation } from './agent-artifact-navigation';

export const PAIRED_AGENT_ARTIFACT_HINT = 'Open it on the paired computer.';

export const PAIRED_AGENT_ARTIFACT_TILE_HOST: AgentArtifactTileHost = {
  resolveAction: (receipt) =>
    isPortableAgentArtifactTarget(receipt.navigationTarget)
      ? {
          kind: 'action',
          onActivate: () => {
            void openAgentArtifactNavigation(receipt.navigationTarget);
          },
        }
      : { kind: 'none', hint: PAIRED_AGENT_ARTIFACT_HINT },
};
