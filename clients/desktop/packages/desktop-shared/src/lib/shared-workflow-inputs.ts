import { APP_ADVISOR_BOT_ID } from '@canopy/agent-actions/families/bots/actions';
import type { Pipeline } from '@canopy/pipeline-interop/document';
import type { SharedAutomationAction } from '@canopy/protocol/automations';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';

export type SharedWorkflowInputKind =
  | { kind: 'project'; projectKind: SharedWorkflowProjectKind }
  | { kind: 'orchestrator'; value: string }
  | { kind: 'text' };

export type SharedWorkflowProjectKind = 'code' | 'cowork' | 'any';

export const SHARED_WORKFLOW_PROJECT_REQUIRED_MESSAGE =
  'Choose a project for this workflow before installing.';

const PROJECT_KIND_BY_STEP: Readonly<Record<string, 'code' | 'cowork'>> = {
  'builtin/create-worktree': 'code',
  'builtin/create-project-entry': 'cowork',
};

const INPUT_REFERENCE = /^\$\{\{\s*inputs\.([A-Za-z0-9_-]+)\s*\}\}$/;

function referencedInput(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return INPUT_REFERENCE.exec(value.trim())?.[1] ?? null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function declaredSteps(
  pipeline: Pipeline | null,
): { uses: unknown; with: Record<string, unknown> }[] {
  const jobs: unknown = pipeline?.jobs;
  if (!isRecord(jobs)) return [];
  const steps: { uses: unknown; with: Record<string, unknown> }[] = [];
  for (const job of Object.values(jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue;
    for (const step of job.steps) {
      const candidate: unknown = step;
      if (!isRecord(candidate) || !isRecord(candidate.with)) continue;
      steps.push({ uses: candidate.uses, with: candidate.with });
    }
  }
  return steps;
}

function parseRaw(rawPipeline: string): Pipeline | null {
  try {
    return parsePipelineText(rawPipeline);
  } catch {
    return null;
  }
}

export interface WorkflowBotInput {
  readonly createsEntry: boolean;
  readonly grouped: boolean;
}

export function workflowBotInputs(
  pipeline: Pipeline | null,
): ReadonlyMap<string, WorkflowBotInput> {
  const found = new Map<string, WorkflowBotInput>();
  for (const step of declaredSteps(pipeline)) {
    const botInput = referencedInput(step.with.bot_id);
    if (botInput === null) continue;
    const creates = step.uses === 'builtin/create-bot-entry';
    const previous = found.get(botInput);
    found.set(botInput, {
      createsEntry: previous?.createsEntry === true || creates,
      grouped: previous?.grouped === true || (creates && 'group' in step.with),
    });
  }
  return found;
}

export function sharedWorkflowInputKinds(
  rawPipeline: string | undefined,
  inputKeys: readonly string[],
): Record<string, SharedWorkflowInputKind> {
  const projectKinds = new Map<string, Set<'code' | 'cowork'>>();
  const pipeline =
    rawPipeline !== undefined && rawPipeline.trim() !== ''
      ? parseRaw(rawPipeline)
      : null;
  const botInputs = workflowBotInputs(pipeline);
  for (const step of declaredSteps(pipeline)) {
    const projectInput =
      referencedInput(step.with.project_id) ??
      (step.uses === 'builtin/create-worktree'
        ? referencedInput(step.with.workspace_id)
        : null);
    if (projectInput !== null) {
      const kinds = projectKinds.get(projectInput) ?? new Set();
      const created =
        typeof step.uses === 'string'
          ? PROJECT_KIND_BY_STEP[step.uses]
          : undefined;
      if (created !== undefined) kinds.add(created);
      projectKinds.set(projectInput, kinds);
    }
  }
  const result: Record<string, SharedWorkflowInputKind> = {};
  for (const key of inputKeys) {
    const kinds = projectKinds.get(key);
    if (kinds !== undefined) {
      const [only, ...rest] = [...kinds];
      result[key] = {
        kind: 'project',
        projectKind: only !== undefined && rest.length === 0 ? only : 'any',
      };
    } else if (botInputs.has(key)) {
      result[key] = { kind: 'orchestrator', value: APP_ADVISOR_BOT_ID };
    } else {
      result[key] = { kind: 'text' };
    }
  }
  return result;
}

export function sharedPipelineInputKinds(
  action: Extract<SharedAutomationAction, { type: 'worktree_pipeline' }>,
): Record<string, SharedWorkflowInputKind> {
  return sharedWorkflowInputKinds(
    action.pipeline.source === 'inline'
      ? action.pipeline.rawPipeline
      : undefined,
    action.inputKeys,
  );
}

export function completeSharedWorkflowInputs(
  kinds: Readonly<Record<string, SharedWorkflowInputKind>>,
  inputs: Readonly<Record<string, string>> | undefined,
): { ok: true; inputs: Record<string, string> } | { ok: false; error: string } {
  const completed: Record<string, string> = { ...inputs };
  for (const [key, kind] of Object.entries(kinds)) {
    if (kind.kind === 'orchestrator') completed[key] = kind.value;
    else if (kind.kind === 'project' && !completed[key]?.trim())
      return { ok: false, error: SHARED_WORKFLOW_PROJECT_REQUIRED_MESSAGE };
  }
  return { ok: true, inputs: completed };
}
