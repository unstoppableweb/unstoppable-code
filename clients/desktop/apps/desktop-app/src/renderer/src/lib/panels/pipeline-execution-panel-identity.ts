import type { ChatTabPanelSeed } from './chat-panel-binding';

export const PIPELINE_EXECUTION_PANEL_TITLE = 'Workflow run';

export function pipelineExecutionPanelIdFor(executionId: string): string {
  return `panel-pipeline-${executionId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

export function pipelineExecutionPanelSeed(
  executionId: string,
): ChatTabPanelSeed {
  return {
    kind: 'pipeline-execution',
    panelId: pipelineExecutionPanelIdFor(executionId),
    title: PIPELINE_EXECUTION_PANEL_TITLE,
    instance: { executionId },
  };
}
