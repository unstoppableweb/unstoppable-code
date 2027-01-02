import type { Pipeline } from '@canopy/execution-engine/types/pipeline';

export const EMPTY_SCRIPT_MESSAGE =
  'A script step is empty. Enter its script before saving.';

export function firstEmptyScriptStep(
  pipeline: Pipeline | null,
): { readonly jobId: string; readonly stepIndex: number } | null {
  if (pipeline === null) return null;
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    const stepIndex = job.steps.findIndex(
      (step) => step.run !== undefined && !step.run && !step.uses,
    );
    if (stepIndex >= 0) return { jobId, stepIndex };
  }
  return null;
}
