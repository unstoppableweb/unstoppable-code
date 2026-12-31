import {
  resolveActionRuntime,
  type ResolvedActionRuntime,
} from '@canopy/execution-engine/node/pipelines/action-resolver';
import {
  getNormalizedTriggerInputDefs,
  mergePipelineInputs,
  resolvePipelineInputs,
} from '@canopy/execution-engine/node/pipelines/executor/execution-context';
import { evaluateCondition } from '@canopy/execution-engine/node/pipelines/executor/expression-evaluator';
import { MAX_NESTED_STEP_DEPTH } from '@canopy/execution-engine/node/pipelines/executor/nesting-limit';
import {
  resolveActionInputs,
  resolveChildEventName,
} from '@canopy/execution-engine/node/pipelines/executor/step-runner';
import type { ExecutionRuntime } from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  childStepInputReader,
  interpolateStepInput,
  type ChildTextReader,
} from '@canopy/execution-engine/pipelines/inline-child-workflow';
import {
  expandStaticMatrix,
  isDynamicMatrix,
  MAX_MATRIX_VARIANTS,
} from '@canopy/execution-engine/pipelines/matrix';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import type {
  ExecutionState,
  Job,
  Pipeline,
  PipelineInputValue,
  PipelineMatrixCombination,
  PipelinePackageCapabilityOverlay,
  PipelineRunTarget,
  PipelineScalar,
  PipelineTriggerType,
  Step,
} from '@canopy/execution-engine/types/pipeline';
import { workerPipelineLaunchLimit } from '@canopy/protocol/canopy-core';
import { withWorkflowLimit } from '../canopy-runtime/daemon-route-telemetry';

export interface KnownRun {
  readonly event: PipelineTriggerType;
  readonly inputs?: Readonly<Record<string, PipelineInputValue>>;
}

interface ChildStepScope {
  readonly runtime: Pick<
    ExecutionRuntime,
    | 'bundledActionsDir'
    | 'getProjectActionsDir'
    | 'getProjectActionsDirCandidates'
  >;
  readonly repoPath: string;
  readonly packageOverlay?: PipelinePackageCapabilityOverlay;
}

interface KnownChildSteps<Definition> {
  readonly definition: Definition;
  readonly levels: readonly number[];
  readonly found: number;
}

type Known = Readonly<Record<string, unknown>>;

interface ChildStep {
  readonly step: Step;
  readonly within: readonly {
    readonly step: Step;
    readonly action: ResolvedActionRuntime;
  }[];
}

function knownRun(
  pipeline: Pipeline,
  event: PipelineTriggerType,
  provided: Readonly<Record<string, string>> | undefined,
): KnownRun {
  if (provided === undefined) return { event };
  try {
    return {
      event,
      inputs: resolvePipelineInputs(
        getNormalizedTriggerInputDefs(normalizePipeline(pipeline), event),
        { ...provided },
      ),
    };
  } catch {
    return { event };
  }
}

export function startedRun(
  pipeline: Pipeline,
  event: PipelineTriggerType | undefined,
  provided: Readonly<Record<string, string>> | undefined,
): KnownRun {
  return knownRun(
    pipeline,
    event ?? resolveChildEventName(pipeline, undefined) ?? 'dispatch',
    provided ?? {},
  );
}

export function resumedRun(
  {
    event_name: event = 'dispatch',
    pipeline_snapshot: snapshot,
    inputs: saved,
  }: Pick<ExecutionState, 'event_name' | 'pipeline_snapshot' | 'inputs'>,
  changed: Readonly<Record<string, string>> | undefined,
): KnownRun {
  try {
    return {
      event,
      inputs: mergePipelineInputs(
        getNormalizedTriggerInputDefs(snapshot, event) ?? snapshot.inputs,
        saved,
        changed && { ...changed },
      ),
    };
  } catch {
    return { event };
  }
}

export function childRun(
  pipeline: Pipeline,
  parent: KnownRun,
  provided: Readonly<Record<string, string>> | undefined,
): KnownRun {
  return knownRun(
    pipeline,
    resolveChildEventName(pipeline, { event_name: parent.event }) ?? 'dispatch',
    provided,
  );
}

function notKnownYet(): never {
  throw new Error('This value is known only during the run.');
}

function knownContext(known: Known): Known {
  return new Proxy(known, {
    get: (target, name): unknown =>
      typeof name === 'string' &&
      Object.prototype.hasOwnProperty.call(target, name)
        ? target[name]
        : notKnownYet(),
  });
}

function neverRuns(step: Step, context: Known): boolean {
  try {
    return !evaluateCondition(step.if, context, {
      success: notKnownYet,
      failure: notKnownYet,
      cancelled: notKnownYet,
    });
  } catch {
    return false;
  }
}

function settleTarget(
  target: PipelineRunTarget,
  settle: (text: string) => string,
): PipelineRunTarget {
  if (target.scope === 'directory')
    return target.path ? { ...target, path: settle(target.path) } : target;
  return target.scope === 'worktree'
    ? {
        ...target,
        workspace_id: settle(target.workspace_id),
        worktree: { id: settle(target.worktree.id) },
      }
    : target;
}

function settleStep(
  step: Step,
  context: Known,
  passedOn?: ChildTextReader,
): Step {
  const settle = (text: string, input = ''): string => {
    try {
      return interpolateStepInput(step, input, text, context, passedOn);
    } catch {
      return text;
    }
  };
  return {
    ...step,
    ...(step.with && {
      with: Object.fromEntries(
        Object.entries(step.with).map(
          ([name, value]): [string, PipelineScalar] => [
            name,
            typeof value === 'string' ? settle(value, name) : value,
          ],
        ),
      ),
    }),
    ...(step.target && { target: settleTarget(step.target, settle) }),
  };
}

function actionInputs(action: ResolvedActionRuntime, step: Step): Known {
  const values: Record<string, unknown> = resolveActionInputs(action, step);
  for (const [name, value] of Object.entries(step.with ?? {}))
    if (typeof value === 'string' && value.includes('${{'))
      Object.defineProperty(values, name, {
        enumerable: true,
        get: notKnownYet,
      });
  return values;
}

function settleChildStep(
  { step, within }: ChildStep,
  known: Known,
  defaultFolder: string | undefined,
): Step | null {
  let context = knownContext(known);
  let folder = defaultFolder;
  let passedOn: ChildTextReader | undefined;
  for (const { step: outer, action } of within) {
    if (neverRuns(outer, context)) return null;
    folder = outer.working_directory ?? folder;
    const inputs = actionInputs(action, settleStep(outer, context));
    passedOn = childStepInputReader(outer, context, passedOn);
    context = knownContext({ inputs });
  }
  if (neverRuns(step, context)) return null;
  folder = step.working_directory ?? folder;
  return {
    ...settleStep(step, context, passedOn),
    ...(folder !== undefined && { working_directory: folder }),
  };
}

function actionOf(
  uses: string,
  scope: ChildStepScope,
): ResolvedActionRuntime | null {
  if (uses.includes('${{')) return null;
  try {
    return resolveActionRuntime(
      uses,
      scope.runtime,
      scope.repoPath,
      scope.packageOverlay,
    );
  } catch {
    return null;
  }
}

function childStepsIn(
  step: Step,
  scope: ChildStepScope,
  within: ChildStep['within'] = [],
): readonly ChildStep[] {
  if (!step.uses) return [];
  const action = actionOf(step.uses, scope);
  if (!action) return notKnownYet();
  const { runs } = action.definition;
  if (runs.using === 'pipeline')
    return step.uses === 'builtin/run-pipeline'
      ? [{ step, within }]
      : notKnownYet();
  if (runs.using !== 'composite') return [];
  const inside = [...within, { step, action }];
  if (inside.length >= MAX_NESTED_STEP_DEPTH) return notKnownYet();
  const found = runs.steps.flatMap((nested) =>
    childStepsIn(nested, scope, inside),
  );
  return found.length > 0 && scope.packageOverlay ? notKnownYet() : found;
}

function matrixValues(
  jobId: string,
  job: Job,
): readonly (PipelineMatrixCombination | undefined)[] {
  const matrix = job.strategy?.matrix;
  return matrix === undefined || isDynamicMatrix(matrix)
    ? [undefined]
    : expandStaticMatrix(jobId, { matrix, dynamic: false });
}

export function knownChildSteps<
  Definition extends Pick<Pipeline, 'jobs' | 'defaults'>,
>(
  definition: Definition,
  { inputs }: KnownRun,
  scope: ChildStepScope,
  budget: { variants: number },
): KnownChildSteps<Definition> {
  const levels: number[] = [];
  let found = 0;
  const jobs = Object.entries(definition.jobs).map(
    ([jobId, job]): [string, Job] => {
      const children = job.steps.flatMap((step) => childStepsIn(step, scope));
      found += children.length;
      const variants = children.length > 0 ? matrixValues(jobId, job) : [];
      const folder =
        job.defaults?.run?.working_directory ??
        definition.defaults?.run?.working_directory;
      const steps = children.flatMap((child) => {
        const settled = new Map<string, Step>();
        for (const matrix of variants) {
          const step = settleChildStep(
            child,
            { ...(inputs && { inputs }), ...(matrix && { matrix }) },
            folder,
          );
          if (step) settled.set(JSON.stringify(step), step);
        }
        budget.variants -= Math.max(0, settled.size - 1);
        if (budget.variants < 0)
          throw withWorkflowLimit(
            new Error('Too many child workflows to check at the start.'),
            workerPipelineLaunchLimit(
              'child_variants_count',
              MAX_MATRIX_VARIANTS - budget.variants,
              'items',
            ),
          );
        levels.push(...Array.from(settled, () => child.within.length));
        return Array.from(settled.values());
      });
      return [jobId, { ...job, steps }];
    },
  );
  return {
    definition: { ...definition, jobs: Object.fromEntries(jobs) },
    levels,
    found,
  };
}
