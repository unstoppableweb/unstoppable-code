import { isPortableAgentArtifactTarget } from '@canopy/protocol/agent-artifacts';
import type { AgentArtifactTileHost } from '@canopy/ui-app/agent-activity';
import { openAgentArtifactNavigation } from './agent-artifact-navigation';

/** Why a tile from another computer's chat doesn't open here. */
export const PAIRED_AGENT_ARTIFACT_HINT = 'Open it on the paired computer.';

/**
 * The tile host of a chat on another computer (CAN-9383), as web Remote
 * Control's is: a receipt is the snapshot that computer recorded. Only a
 * destination that names the same item everywhere (a shared or catalog item,
 * an https link) opens, through this computer's own artifact navigation; one
 * local to that computer, unknown or malformed stays inert with a hint.
 */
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
