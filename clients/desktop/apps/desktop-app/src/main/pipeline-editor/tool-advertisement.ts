import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import type { PipelineEditorToolKey } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  isWorkflowAssistantScopeId,
} from '@canopy/desktop-shared/types';

const REQUIRED_INTERFACE_TOOLS: Partial<
  Record<PipelineEditorToolKey, readonly InterfaceToolName[]>
> = {
  pipeline_list: ['ui.pipeline_editor.list'],
  pipeline_open: ['ui.pipeline_editor.open'],
  pipeline_create: ['ui.pipeline_editor.create'],
  pipeline_get_current: ['ui.pipeline_editor.get_current'],
  pipeline_set_yaml: [
    'ui.pipeline_editor.set_yaml',
    'ui.pipeline_editor.adopt_saved',
  ],
  pipeline_save: [
    'ui.pipeline_editor.prepare_save',
    'ui.pipeline_editor.adopt_saved',
  ],
  navigation_to_list: ['ui.pipeline_editor.to_list'],
};

export function isPipelineEditorToolAdvertised(
  key: PipelineEditorToolKey,
  interfaceTools: readonly InterfaceToolName[] | undefined,
  scope?: { readonly projectId: string; readonly worktreeId: string },
): boolean {
  if (
    key === 'workflow_attachment_read' &&
    !(
      scope?.projectId === PIPELINE_EDITOR_PROJECT_ID &&
      isWorkflowAssistantScopeId(scope.worktreeId)
    )
  )
    return false;
  return (REQUIRED_INTERFACE_TOOLS[key] ?? []).every(
    (name) => interfaceTools?.includes(name) ?? false,
  );
}
