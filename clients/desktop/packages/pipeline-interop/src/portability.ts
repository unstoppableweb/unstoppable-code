import { isPortablePipelineTriggerType } from '@canopy/protocol/pipelines';
import {
  getTriggerTypes,
  type Pipeline,
  type PipelineTrigger,
} from './document';
import { parsePipelineText } from './parse-pipeline';

export const LOCAL_ONLY_PIPELINE_TRIGGER_MESSAGE =
  "Curated workflows can't have a Workflow trigger yet.";

const MAX_INLINE_CHILD_DEPTH = 8;

function declaresLocalOnlyPipelineTrigger(
  trigger: PipelineTrigger | undefined | null,
): boolean {
  return getTriggerTypes(trigger).some(
    (type) => !isPortablePipelineTriggerType(type),
  );
}

export function pipelineDeclaresLocalOnlyTrigger(
  pipeline: Pipeline,
  depth = 0,
): boolean {
  if (declaresLocalOnlyPipelineTrigger(pipeline.on)) return true;
  const jobs: unknown = pipeline.jobs;
  if (jobs === null || typeof jobs !== 'object') return false;
  const jobValues: readonly unknown[] = Object.values(jobs);
  for (const job of jobValues) {
    if (job === null || typeof job !== 'object') continue;
    const steps: unknown = 'steps' in job ? job.steps : undefined;
    if (!Array.isArray(steps)) continue;
    const stepValues: readonly unknown[] = steps;
    for (const step of stepValues) {
      if (step === null || typeof step !== 'object') continue;
      const settings: unknown = 'with' in step ? step.with : undefined;
      const inline =
        settings !== null &&
        typeof settings === 'object' &&
        'pipeline_yaml' in settings
          ? settings.pipeline_yaml
          : undefined;
      if (typeof inline !== 'string') continue;
      if (depth >= MAX_INLINE_CHILD_DEPTH) return true;
      let child: Pipeline;
      try {
        child = parsePipelineText(inline);
      } catch {
        continue;
      }
      if (pipelineDeclaresLocalOnlyTrigger(child, depth + 1)) return true;
    }
  }
  return false;
}

export function rawPipelineDeclaresLocalOnlyTrigger(raw: string): boolean {
  let pipeline: Pipeline;
  try {
    pipeline = parsePipelineText(raw);
  } catch {
    return false;
  }
  return pipelineDeclaresLocalOnlyTrigger(pipeline);
}
