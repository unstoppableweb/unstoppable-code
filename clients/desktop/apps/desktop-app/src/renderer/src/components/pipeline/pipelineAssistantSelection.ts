import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import type { PipelineAssistantSelection } from '@canopy/ui-app/workflows';
import type { PipelineEditorSelection } from '@/lib/pipelineEditor';

/**
 * The flow's selection, named as the flow names it: a job by its name or
 * id, a step by its name, its id, or its place in the job.
 */
export function pipelineAssistantSelection(
  pipeline: Pipeline | null,
  selection: PipelineEditorSelection,
): PipelineAssistantSelection | null {
  if (pipeline === null || selection.type === 'none') return null;
  const job = pipeline.jobs[selection.jobId];
  if (job === undefined) return null;
  const jobLabel = job.name || selection.jobId;
  if (selection.type === 'job') {
    return { kind: 'job', label: jobLabel, jobLabel };
  }
  const step = job.steps[selection.stepIndex];
  if (step === undefined) return null;
  return {
    kind: 'step',
    label: step.name || step.id || `Step ${selection.stepIndex + 1}`,
    jobLabel,
  };
}
