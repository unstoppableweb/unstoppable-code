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

/**
 * What the executor refuses in a Run another workflow step because of how
 * two of its settings go together (CAN-7836 phase 05b). Setup writes each
 * edit as typed and shows these from the step as it is; the Designer save
 * refuses a step that has any.
 */
export interface RunWorkflowStepProblems {
  /** The child can't run where the step's target puts it. */
  readonly scope: string | null;
  /** A typed-in `cwd` beside a typed-in directory path. */
  readonly cwdAndPath: string | null;
}

const RUN_WORKFLOW_CWD_AND_PATH =
  'The step’s cwd input and this directory path can’t both be set. Remove cwd in More inputs, or clear the path.';

const SCOPE_LABELS: Readonly<Record<PipelineExecutionScope, string>> = {
  global: 'Global',
  directory: 'Directory',
  worktree: 'Worktree',
};

/**
 * Text that is set however the step runs: not blank once its expressions
 * are filled in. The executor fills in a step's `with` values and target
 * path with `interpolateExpression` (step-interpolation.ts), which replaces
 * each complete one-line `${{ }}` (`TEMPLATE_EXPRESSION_PATTERN` in
 * expression-evaluator.ts). Text beside them, an unfinished `${{`, or one
 * spanning lines stays as written.
 */
export function literalSet(text: string): boolean {
  return text.replace(/\$\{\{\s*.*?\s*\}\}/g, '').trim() !== '';
}

/**
 * The scopes a workflow's definition declares, as the executor normalizes
 * them (`normalizePipelineScopes`), or null when they don't normalize.
 */
export function scopesOf(
  content: Pipeline,
): readonly PipelineExecutionScope[] | null {
  const raw: unknown = Reflect.get(content, 'scope');
  // Only a declaration `normalizePipelineScopes` takes, which it then
  // can't refuse: unset, one scope, or unique scopes.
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

/**
 * Each problem the step has, from its inputs, its target and the child's
 * scopes (null while they're unknown: not read yet, or not readable).
 *
 * - Scope: the executor checks a child's scopes against the target it
 *   resolves (`executionContextSatisfies` in `runNestedPipelineAction`).
 *   Inherit takes the parent run's scope, known only once a run starts.
 * - `cwd` and path: `runNestedPipelineAction` refuses a step whose `cwd`
 *   and directory path both fill in. A value filled in when the step runs
 *   is checked then.
 */
export function runWorkflowStepProblems(
  // `null` is read from YAML (`cwd:` with no value).
  inputs: Readonly<Record<string, PipelineScalar | null>>,
  target: PipelineRunTarget | undefined,
  childScopes: readonly PipelineExecutionScope[] | null,
): RunWorkflowStepProblems {
  // Read from YAML, whatever it holds.
  const raw: unknown = target;
  const scope: unknown =
    typeof raw === 'object' && raw !== null
      ? Reflect.get(raw, 'scope')
      : undefined;
  const path: unknown =
    scope === 'directory' && typeof raw === 'object' && raw !== null
      ? Reflect.get(raw, 'path')
      : undefined;
  // The executor reads every `with` value it's given as text
  // (`resolveActionInputs`: `String(value)`), so `false` or `null` is a
  // `cwd` too. A directory path must be text (`normalizePipelineRunTarget`).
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

/**
 * The workflows the picker offers, by the reference a step writes for
 * each: a saved or bundled workflow by its ID. The child resolver
 * (`resolveUncheckedChildPipeline` in execution-engine's
 * child-pipeline-resolver.ts) tries a reference as a saved workflow's ID,
 * then a bundled one's, before it looks for any file, so the ID always runs
 * the definition shown. A bundled workflow a saved one shares its ID with
 * would never run, so it isn't offered. Project workflows aren't offered:
 * which file a name runs depends on files this window can't see (see the
 * ledger's round 6 entry), so they're set by reference.
 */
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
    // Disabled workflows are hidden from every run picker.
    if (disabled.has(info.id)) return [];
    return [{ ref: info.id, info }];
  });
}

/** How the host reads a listed workflow's definition. */
export function lookupOf(info: PipelineInfo): PipelineLookupRequest | null {
  return info.source === 'user' || info.source === 'bundled'
    ? { id: info.id, source: info.source }
    : null;
}

/**
 * The reference each step's child was listed under when Setup showed it,
 * by the step as it is now. The save reads that child's definition again,
 * so a child changed since is checked as it is now. A step changed
 * elsewhere, never shown in Setup, or set by reference is unknown, and the
 * executor checks it at run time.
 */
const listedChildren = new WeakMap<object, string>();

export function rememberListedChild(
  step: object,
  reference: string | null,
): void {
  if (reference === null) listedChildren.delete(step);
  else listedChildren.set(step, reference);
}

/**
 * The trigger a child run takes for each trigger this workflow can start
 * on, as the executor picks it (`resolveChildEventName` in
 * execution-engine's step-runner.ts): the parent's own when the child
 * declares it, else Workflow for a child that declares Workflow but not
 * Run, else Run (the executor's default event).
 */
const RUN_EVENT: PipelineTriggerType = 'dispatch';

/**
 * The events a workflow can run under: each trigger it declares, and Run
 * as well unless it declares Workflow. Run as another workflow's child with
 * an event it doesn't declare, the executor gives it no event
 * (`resolveChildEventName`), which `executePipeline` reads as Run
 * (`event_name: options.eventName ?? 'dispatch'` in pipeline-executor.ts),
 * whether it declares Run or not. One that declares Workflow but not Run
 * runs as Workflow instead.
 */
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

/** The event the child runs as for each event its parent runs under. */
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

/**
 * The definition of the workflow a reference names in this window's list,
 * read now, or null when it isn't listed or can't be read.
 */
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

/** The names the executor reads `event_name` under, for this brand. */
const RUN_CONTEXT_ROOTS = runContextRoots(BRAND.internalName);

/** The event a step condition's entry filter names, by its type. */
const ENTRY_TYPES: Readonly<Record<WorkflowManualEntry, PipelineTriggerType>> =
  {
    run: 'dispatch',
    'approved-plan': 'plan_ready',
    'new-task': 'task_ready',
  };

/**
 * The events the parent can run under (`parentRunEvents`) that can reach
 * `step` in job `jobId`, or null when that can't be told. Without `jobId`,
 * the step's own job, and null when the step is in more than one (a YAML
 * alias): each copy runs under its own job's condition. The job's and the
 * step's `if` are read as the Designer reads them (`conditionShape`): an
 * entry filter admits only the events it names (`event_name` is the run's
 * trigger), a condition that reads nothing of the run admits all, and one
 * that reads the run some other way is unknown. Ancestors a job `needs`
 * aren't followed, so this may keep an event that can't reach the step,
 * and the checks that use it refuse only what no kept event allows.
 */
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

/**
 * Why the child refuses the step's stored inputs under every trigger it can
 * run as from `parentEvents` (those that reach the step), as
 * `resolvePipelineInputs` refuses a name its trigger doesn't declare, or
 * null. The inputs must be taken whole by one trigger: a name only another
 * trigger declares is refused on that run. Inputs Setup can't read as an
 * object (an expression in them), a child whose inputs can't be read, and a
 * step no event reaches are the run's to check.
 */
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

/**
 * The first Run another workflow step with a problem, and the problem, for
 * the Designer save: a step the executor would refuse can't be saved. The
 * child a step's reference named in Setup is read again through
 * `readChild`, so its scopes and inputs are checked as they are now; one it
 * can't read is unknown, and the executor checks it at run time.
 */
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
          // Unread, the child is the executor's to check.
          reportClientAppError(error);
        }
      }
      const problems = runWorkflowStepProblems(
        inputs,
        step.target,
        child === null ? null : scopesOf(child),
      );
      // This copy of the step, under its own job's condition.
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
