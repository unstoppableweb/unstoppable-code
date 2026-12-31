import {
  stageCanopyToolVisual,
  type CanopyToolVisualPorts,
} from '@canopy/execution-engine/node/canopy-tools/visuals';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { isChatVisualsEnabled } from '../lib/chat-visuals-feature-flag';
import { activeAgentCoreOperations } from './active-agent-core-operations';
import { inlineVisualImages } from './prepare-visual-html';
import {
  measureVisualThroughCore,
  previewVisualThroughCore,
} from './visual-core-client';

export function createShowVisualHost(target: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  cwd: string;
}): CanopyToolVisualPorts {
  const { cwd, ...chat } = target;
  const scope = { projectId: chat.projectId, worktreeId: chat.worktreeId };
  return {
    enabled: isChatVisualsEnabled,
    inlineImages: (html) => inlineVisualImages(html, { scope, cwd }),
    measure: measureVisualThroughCore,
    preview: previewVisualThroughCore,
    stage: (document) =>
      stageCanopyToolVisual(
        activeAgentCoreOperations('visuals'),
        {
          clientInstanceId: 'desktop-main',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        },
        chat,
        document,
      ),
  };
}
