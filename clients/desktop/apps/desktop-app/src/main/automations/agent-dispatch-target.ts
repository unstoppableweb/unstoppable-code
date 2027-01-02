import { scheduleTriggerStop } from '@canopy/desktop-shared/lib/schedule-run-event';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import { getStoredPipelineBySource } from '../pipelines/pipeline-service';
import { scheduleTriggerStopMessage } from './scheduled-workflow-refusal';

export function agentDispatchTargetRefusal(action: unknown): string | null {
  if (
    typeof action !== 'object' ||
    action === null ||
    !('type' in action) ||
    action.type !== 'worktree_pipeline' ||
    !('pipelineId' in action) ||
    typeof action.pipelineId !== 'string'
  )
    return null;
  const declared =
    'pipelineSource' in action ? action.pipelineSource : undefined;
  const sources: readonly ('user' | 'bundled')[] =
    declared === 'user' || declared === 'bundled'
      ? [declared]
      : declared === undefined
        ? ['user', 'bundled']
        : [];
  const pipelineId = action.pipelineId;
  for (const source of sources) {
    const stored = getStoredPipelineBySource(source, pipelineId);
    if (!stored.success || !stored.data) continue;
    const stop = scheduleTriggerStop(
      getTriggerTypes(stored.data.content.on),
      true,
    );
    return stop === undefined ? null : scheduleTriggerStopMessage(stop);
  }
  return null;
}
