import type {
  Pipeline,
  PipelineInfo,
  PipelineLookupRequest,
  PipelineRunTarget,
  PipelineScalar,
  PipelineTriggerType,
} from '@canopy/execution-engine/types/pipeline';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import { BRAND } from '@canopy/brand/current';
import { conditionShape } from '@canopy/pipeline-interop/workflow-designer-conditions';
import {
  runContextRoots,
  type WorkflowManualEntry,
} from '@canopy/pipeline-interop/workflow-designer-trigger';
import {
  executionContextSatisfies,
  isPipelineExecutionScope,
  normalizePipelineScopes,
  reachableExecutionContexts,
} from '@canopy/pipeline-interop/scope';
import type { PipelineExecutionScope } from '@canopy/protocol/pipelines';
import { builtinActionId, readWorkflowInputs } from '@canopy/ui-app/workflows';
import { resolvePipelineTriggerInputs } from '@/lib/pipelineTriggerInputs';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { loadDisabledPipelineIdsBestEffort } from '@/lib/pipelineEnablement';

export interface RunWorkflowStepProblems {
  readonly scope: string | null;
  readonly cwdAndPath: string | null;
}

const RUN_WORKFLOW_CWD_AND_PATH =
  'The step’s cwd input and this directory path can’t both be set. Remove cwd in More inputs, or clear the path.';

const SCOPE_LABELS: Readonly<Record<PipelineExecutionScope, string>> = {
  global: 'Global',
  directory: 'Directory',
  worktree: 'Worktree',
};

export function literalSet(text: string): boolean {
  return text.replace(/\$\{\{\s*.*?\s*\}\}/g, '').trim() !== '';
}

export function scopesOf(
  content: Pipeline,
): readonly PipelineExecutionScope[] | null {
  const raw: unknown = Reflect.get(content, 'scope');
  const valid =
    raw === undefined ||
    raw === null ||
    isPipelineExecutionScope(raw) ||
    (Array.isArray(raw) &&
      raw.length > 0 &&
      raw.every(isPipelineExecutionScope) &&
      new Set(raw).size === raw.length);
  return valid ? normalizePipelineScopes(raw, 'Workflow') : null;
}

export function runWorkflowStepProblems(
  inputs: Readonly<Record<string, PipelineScalar | null>>,
  target: PipelineRunTarget | undefined,
  childScopes: readonly PipelineExecutionScope[] | null,
): RunWorkflowStepProblems {
  const raw: unknown = target;
  const scope: unknown =
    typeof raw === 'object' && raw !== null
      ? Reflect.get(raw, 'scope')
      : undefined;
  const path: unknown =
    scope === 'directory' && typeof raw === 'object' && raw !== null
      ? Reflect.get(raw, 'path')
      : undefined;
  const cwd = inputs.cwd;
  const cwdAndPath =
    cwd !== undefined &&
    literalSet(String(cwd)) &&
    typeof path === 'string' &&
    literalSet(path)
      ? RUN_WORKFLOW_CWD_AND_PATH
      : null;
  let scopeProblem: string | null = null;
  if (
    childScopes !== null &&
    (scope === 'global' || scope === 'directory' || scope === 'worktree') &&
    !executionContextSatisfies(childScopes, scope)
  ) {
    const runs = reachableExecutionContexts(childScopes).map(
      (reachable) => SCOPE_LABELS[reachable],
    );
    scopeProblem = `This workflow can’t run at ${SCOPE_LABELS[scope]}, where this step runs it. It runs at ${runs.join(' or ')}.`;
  }
  return { scope: scopeProblem, cwdAndPath };
}

export function savedWorkflowChoices(
  listed: readonly PipelineInfo[],
  disabled: ReadonlySet<string>,
): readonly { readonly ref: string; readonly info: PipelineInfo }[] {
  const savedIds = new Set(
    listed.filter((info) => info.source === 'user').map((info) => info.id),
  );
  return listed.flatMap((info) => {
    if (info.source !== 'user' && info.source !== 'bundled') return [];
    if (info.source === 'bundled' && savedIds.has(info.id)) return [];
    if (disabled.has(info.id)) return [];
    return [{ ref: info.id, info }];
  });
}

export function lookupOf(info: PipelineInfo): PipelineLookupRequest | null {
  return info.source === 'user' || info.source === 'bundled'
    ? { id: info.id, source: info.source }
    : null;
}

const listedChildren = new WeakMap<object, string>();

export function rememberListedChild(
  step: object,
  reference: string | null,
): void {
  if (reference === null) listedChildren.delete(step);
  else listedChildren.set(step, reference);
}

const RUN_EVENT: PipelineTriggerType = 'dispatch';

export function parentRunEvents(
  parentTriggers: readonly PipelineTriggerType[],
): readonly PipelineTriggerType[] {
  return [
    ...new Set([
      ...parentTriggers,
      ...(parentTriggers.includes('workflow') ? [] : [RUN_EVENT]),
    ]),
  ];
}

export function childTriggers(
  content: Pipeline,
  parentEvents: readonly PipelineTriggerType[],
): readonly PipelineTriggerType[] {
  const declared = getTriggerTypes(content.on);
  const fallback: PipelineTriggerType =
    !declared.includes('dispatch') && declared.includes('workflow')
      ? 'workflow'
      : 'dispatch';
  return [
    ...new Set(
      parentEvents.map((event) =>
        declared.includes(event) ? event : fallback,
      ),
    ),
  ];
}

export async function readListedChild(
  reference: string,
): Promise<Pipeline | null> {
  const [stored, disabled] = await Promise.all([
    window.pipelines.list(),
    loadDisabledPipelineIdsBestEffort(),
  ]);
  if (!stored.success) return null;
  const info = savedWorkflowChoices(stored.data ?? [], disabled).find(
    (choice) => choice.ref === reference,
  )?.info;
  const lookup = info === undefined ? null : lookupOf(info);
  if (lookup === null) return null;
  const read = await window.pipelines.get(lookup);
  return read.success && read.data ? read.data.content : null;
}

const RUN_CONTEXT_ROOTS = runContextRoots(BRAND.internalName);

const ENTRY_TYPES: Readonly<Record<WorkflowManualEntry, PipelineTriggerType>> =
  {
    run: 'dispatch',
    'approved-plan': 'plan_ready',
    'new-task': 'task_ready',
  };

export function stepReachingTriggers(
  pipeline: Pipeline,
  step: object,
  jobId?: string,
): readonly PipelineTriggerType[] | null {
  const owners = Object.entries(pipeline.jobs).filter(
    ([id, job]) =>
      (jobId === undefined || id === jobId) &&
      job.steps.some((candidate) => candidate === step),
  );
  const [owner] = owners;
  if (owner === undefined || owners.length > 1) return null;
  const [, job] = owner;
  let reaching = parentRunEvents(getTriggerTypes(pipeline.on));
  for (const condition of [job.if, Reflect.get(step, 'if')]) {
    const shape = conditionShape(condition, RUN_CONTEXT_ROOTS);
    if (shape.kind === 'context') return null;
    if (shape.kind !== 'filter') continue;
    const admitted = new Set(shape.entries.map((entry) => ENTRY_TYPES[entry]));
    reaching = reaching.filter((trigger) => admitted.has(trigger));
  }
  return reaching;
}

function refusedChildInputs(
  stored: PipelineScalar | null | undefined,
  child: Pipeline,
  parentEvents: readonly PipelineTriggerType[],
): string | null {
  if (parentEvents.length === 0) return null;
  const values = readWorkflowInputs(
    stored === undefined || stored === null ? undefined : String(stored),
  );
  if (values === null) return null;
  const declared = childTriggers(child, parentEvents).map((trigger) =>
    resolvePipelineTriggerInputs(child, trigger),
  );
  if (declared.some((entry) => entry.error !== null)) return null;
  const names = Object.keys(values);
  const takes = (entry: (typeof declared)[number], name: string): boolean =>
    Object.prototype.hasOwnProperty.call(entry.inputDefs, name);
  const undeclared = names.find(
    (name) => !declared.some((entry) => takes(entry, name)),
  );
  if (undeclared !== undefined)
    return `The chosen workflow doesn’t declare the input ${undeclared}, so the run refuses it. Remove it in Setup.`;
  if (declared.some((entry) => names.every((name) => takes(entry, name))))
    return null;
  return 'The chosen workflow takes these inputs only under different triggers, so every run of this step refuses some of them. Keep only inputs one trigger takes.';
}

export async function firstRunWorkflowProblem(
  pipeline: Pipeline | null,
  readChild: (reference: string) => Promise<Pipeline | null>,
): Promise<{
  readonly jobId: string;
  readonly stepIndex: number;
  readonly message: string;
} | null> {
  if (pipeline === null) return null;
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    for (const [stepIndex, step] of job.steps.entries()) {
      if (typeof step.uses !== 'string') continue;
      if (builtinActionId(step.uses) !== 'run-pipeline') continue;
      const inputs = step.with ?? {};
      const reference =
        inputs.pipeline === undefined ? '' : String(inputs.pipeline).trim();
      const listed = listedChildren.get(step);
      let child: Pipeline | null = null;
      if (listed !== undefined && listed === reference) {
        try {
          child = await readChild(reference);
        } catch (error) {
          reportClientAppError(error);
        }
      }
      const problems = runWorkflowStepProblems(
        inputs,
        step.target,
        child === null ? null : scopesOf(child),
      );
      const reaching = stepReachingTriggers(pipeline, step, jobId);
      const refusedInputs =
        child === null || reaching === null
          ? null
          : refusedChildInputs(inputs.inputs, child, reaching);
      const message = problems.scope ?? problems.cwdAndPath ?? refusedInputs;
      if (message !== null) return { jobId, stepIndex, message };
    }
  }
  return null;
}
