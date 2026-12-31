import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import { scheduledUserPipeline } from '@/lib/workflows/library-projection';
import type { WorkflowLibraryTarget } from './useWorkflowLibraryRows';

export function revealedPipelineRowKey(
  targets: ReadonlyMap<string, WorkflowLibraryTarget>,
  pipelineId: string,
  rowKeys: ReadonlySet<string>,
): string | null {
  const pipelines: PipelineInfo[] = [];
  for (const target of Array.from(targets.values())) {
    if (target.kind === 'pipeline') pipelines.push(target.pipeline);
  }
  let key: string | null = null;
  let pipeline: PipelineInfo | undefined;
  for (const [entryKey, target] of Array.from(targets)) {
    if (
      target.kind === 'pipeline' &&
      target.pipeline.id === pipelineId &&
      target.pipeline.source !== 'project'
    ) {
      key = entryKey;
      pipeline = target.pipeline;
      break;
    }
  }
  if (key === null || rowKeys.has(key) || pipeline?.source !== 'user') {
    return key;
  }
  for (const [entryKey, target] of Array.from(targets)) {
    if (target.kind !== 'automation' || !rowKeys.has(entryKey)) continue;
    const { activity } = target;
    if (
      activity.ownedPipeline?.pipelineId === pipelineId ||
      activity.workflowSchedule?.pipelineId === pipelineId ||
      scheduledUserPipeline(activity, pipelines)?.id === pipelineId
    ) {
      return entryKey;
    }
  }
  return key;
}
