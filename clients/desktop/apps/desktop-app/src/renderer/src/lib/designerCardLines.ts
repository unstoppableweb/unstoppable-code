import { getModelDisplayName } from '@canopy/agent-transcript/lib/model-resolver';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import {
  builtinActionId,
  workflowStepCardDetail,
  workflowStepCardKey,
  workflowStepCardWarning,
  workflowStepIssuePath,
  type WorkflowDesignerCardLines,
} from '@canopy/ui-app/workflows';
import type { ValidationIssue } from '@/lib/pipelineEditor';
import {
  designerAgentModelId,
  designerAgentModelListed,
} from '@/lib/designerAgentHarness';

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A model as the Designer's picker shows it: the catalog's name for one it
 * lists, and the ID or alias as written otherwise (`DesignerModelChoice`).
 */
function designerModelLabel(
  pipeline: Pick<Pipeline, 'model_aliases'>,
  model: string,
): string {
  const listed =
    designerAgentModelId(pipeline, model) === model.trim() &&
    designerAgentModelListed(pipeline, model);
  return listed ? getModelDisplayName(model.trim()) : model.trim();
}

/**
 * Each step card's lines (CAN-7836 phase 08): its detail from the Setup
 * readers, and its draft validation issue (`getDraftValidation`, by the
 * step's issue path), errors before warnings. Pass no issues for a
 * read-only workflow: it shows none.
 */
export function designerCardLines(
  pipeline: Pipeline,
  issues: readonly ValidationIssue[],
  workflowLabel?: (reference: string) => string | null,
): ReadonlyMap<string, WorkflowDesignerCardLines> {
  const byPath = new Map<string, ValidationIssue>();
  for (const issue of [
    ...issues.filter((candidate) => candidate.type === 'error'),
    ...issues.filter((candidate) => candidate.type === 'warning'),
  ])
    if (!byPath.has(issue.path)) byPath.set(issue.path, issue);
  const context = {
    modelLabel: (model: string): string => designerModelLabel(pipeline, model),
    ...(workflowLabel ? { workflowLabel } : {}),
  };
  const lines = new Map<string, WorkflowDesignerCardLines>();
  // Read as the YAML holds it, whatever its shape: a draft can hold a job or
  // step that isn't a map, and the card reads its fields by type.
  const jobs: unknown = pipeline.jobs;
  if (!isRecord(jobs)) return lines;
  for (const [jobId, job] of Object.entries(jobs)) {
    const steps: unknown = isRecord(job) ? job['steps'] : undefined;
    if (!Array.isArray(steps)) continue;
    steps.forEach((value: unknown, stepIndex) => {
      const step = isRecord(value) ? value : {};
      const detail = workflowStepCardDetail(
        {
          uses: step['uses'],
          run: step['run'],
          shell: step['shell'],
          working_directory: step['working_directory'],
          with: step['with'],
        },
        context,
      );
      const issue = byPath.get(workflowStepIssuePath(jobId, stepIndex));
      if (detail === null && issue === undefined) return;
      lines.set(workflowStepCardKey(jobId, stepIndex), {
        ...(detail !== null ? { detail } : {}),
        ...(issue !== undefined
          ? { warning: workflowStepCardWarning(issue.message) }
          : {}),
      });
    });
  }
  return lines;
}

/**
 * Whether a step runs another workflow (`run-pipeline`), so its card names
 * that workflow and the host lists them.
 */
export function pipelineRunsWorkflow(pipeline: Pipeline): boolean {
  const jobs: unknown = pipeline.jobs;
  if (!isRecord(jobs)) return false;
  return Object.values(jobs).some((job: unknown) => {
    const steps: unknown = isRecord(job) ? job['steps'] : undefined;
    return (
      Array.isArray(steps) &&
      steps.some((step: unknown) => {
        const uses: unknown = isRecord(step) ? step['uses'] : undefined;
        return (
          typeof uses === 'string' && builtinActionId(uses) === 'run-pipeline'
        );
      })
    );
  });
}
