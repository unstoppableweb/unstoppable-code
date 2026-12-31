import type { Pipeline } from '@canopy/execution-engine/types/pipeline';

export const EMPTY_SCRIPT_MESSAGE =
  'A script step is empty. Enter its script before saving.';

/**
 * The first script step whose script is empty, which a save can't store:
 * `normalizePipeline` takes a step with exactly one of a truthy `run` or a
 * truthy `uses`, so an empty `run` is refused only with no `uses` beside it.
 */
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
