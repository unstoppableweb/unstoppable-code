import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  type ChatTabPluginSelections,
  type DeferredToolsReloadAdditions,
} from '../types';
import { mergeChatPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
export { mergeChatPluginSelections };
export { withSavedRemoteSelectionFields } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { withRequiredPipelineEditorSkill } from './pipeline-editor-tools';

export function mergeDeferredToolsReloadAdditions(
  base: ChatTabPluginSelections | undefined,
  additions: DeferredToolsReloadAdditions,
  target: { projectId: string; worktreeId: string },
): ChatTabPluginSelections {
  const merged = mergeChatPluginSelections(
    base ?? {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
    },
    {
      collectionIds: [],
      skillRefs: additions.skillRefs,
      pluginRefs: additions.pluginRefs,
      mcpServerRefs: additions.mcpServerRefs,
    },
  );
  if (
    target.projectId === PIPELINE_EDITOR_PROJECT_ID &&
    target.worktreeId === PIPELINE_EDITOR_WORKTREE_ID
  )
    return withRequiredPipelineEditorSkill(merged);
  return merged;
}
