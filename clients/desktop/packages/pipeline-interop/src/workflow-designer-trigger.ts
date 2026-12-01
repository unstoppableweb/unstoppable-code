/**
 * The workflow designer's trigger card (CAN-4224 phase 04): how a workflow
 * starts, read from `on:`, and which steps run only for one entry. Its one
 * edit writes `on:` and nothing else, and never adds or removes `workflow`,
 * whose two-release rollout CAN-5782 owns.
 */
import {
  getTriggerInputDefs,
  getTriggerTypes,
  setTriggerInputDefs,
  setTriggerTypes,
  type Pipeline,
  type PipelineInputDef,
  type PipelineTriggerType,
} from './document';
import {
  conditionGuard,
  conditionNeverRuns,
  conditionShape,
  jobConditionDefersMatrix,
  jobHasStartupExpressions,
  jobMatrixContextUse,
  jobOutputsContextUse,
  jobReadsInputs,
  jobStartupContextUse,
  parsesAsCondition,
  readEntryCondition,
  readsContext,
  stepCanStopOnEntry,
  stepReadsInputs,
  templateContextUse,
  type ContextUse,
} from './workflow-designer-conditions';

/** A brand's internal name as the expression root it is read under. */
export function toExpressionRoot(value: string): string {
  return value
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part, index) =>
      index === 0 ? part : `${part.charAt(0).toUpperCase()}${part.slice(1)}`,
    )
    .join('');
}

/**
 * The names the executor puts a run's context under, `event_name` with it:
 * `canopy`, the brand's internal name, and that name as an expression root.
 */
export function runContextRoots(brandInternalName: string): readonly string[] {
  return [
    ...new Set([
      'canopy',
      brandInternalName,
      toExpressionRoot(brandInternalName),
    ]),
  ];
}

/** The entries a person can start a workflow from by hand. */
export type WorkflowManualEntry = 'run' | 'approved-plan' | 'new-task';

export const WORKFLOW_MANUAL_ENTRIES: readonly WorkflowManualEntry[] = [
  'run',
  'approved-plan',
  'new-task',
];

const CHILD_PARENT_EVENTS: readonly (WorkflowManualEntry | 'other')[] = [
  ...WORKFLOW_MANUAL_ENTRIES,
  'other',
];

/**
 * The `event_name` a child-callable workflow receives for a parent event,
 * matching `resolveChildEventName` in `step-runner.ts` (falling back to
 * `dispatch` while Run is declared, or `workflow` otherwise).
 */
function childEventForParent(
  parent: WorkflowManualEntry | 'other',
  declared: ReadonlySet<WorkflowManualEntry>,
): WorkflowManualEntry | 'workflow' {
  if (parent !== 'other' && declared.has(parent)) return parent;
  return declared.has('run') ? 'run' : 'workflow';
}

const TRIGGER_OF: Readonly<Record<WorkflowManualEntry, PipelineTriggerType>> = {
  run: 'dispatch',
  'approved-plan': 'plan_ready',
  'new-task': 'task_ready',
};

const ENTRY_OF: Readonly<Partial<Record<string, WorkflowManualEntry>>> = {
  dispatch: 'run',
  plan_ready: 'approved-plan',
  task_ready: 'new-task',
};

export interface WorkflowTrigger {
  /** The manual entries `on:` turns on, in the card's order. */
  readonly entries: readonly WorkflowManualEntry[];
  /** `on:` names `workflow`, which the card shows and never changes. */
  readonly fromWorkflow: boolean;
  /**
   * Steps that run for one entry only, keyed `step:<job>:<index>` like the
   * stack's cards: their `if` is exactly an `event_name` test for it.
   */
  readonly stepEntries: ReadonlyMap<string, WorkflowManualEntry>;
  /** Jobs whose own `if` runs them for one entry only, by job ID. */
  readonly jobEntries: ReadonlyMap<string, WorkflowManualEntry>;
  /**
   * Steps and jobs whose `if` is an entry filter Settings writes (CAN-7836):
   * two entries, or entries joined with another condition. Each runs only
   * from `entries`. `stepIndex` is absent for a job.
   */
  readonly entrySets: readonly {
    readonly jobId: string;
    readonly stepIndex?: number;
    readonly name?: string;
    readonly entries: readonly WorkflowManualEntry[];
    /** The additional condition beside the entry filter, when present. */
    readonly rest?: string;
  }[];
  /**
   * Steps whose templates read an entry's event data (`<root>.event.<type>`):
   * they need one of those entries, so turning the last of them off is
   * refused, and so is turning on one that doesn't supply it.
   */
  readonly entryData: readonly {
    readonly jobId: string;
    readonly stepIndex?: number;
    readonly name?: string;
    readonly entries: readonly WorkflowManualEntry[];
  }[];
  /**
   * Steps and jobs whose `if` reads the run context in a way Settings
   * doesn't write (its entry or event data, in any other spelling), or whose
   * templates read event data by a key worked out while they run: the card
   * can't tell which entries they need, so it changes none while they exist
   * (CAN-7836). `stepIndex` is absent for a job.
   */
  readonly entryReaders: readonly {
    readonly jobId: string;
    readonly stepIndex?: number;
    readonly name?: string;
  }[];
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The trigger types a step condition tests for, when it is exactly
 * `<root>.event_name == '<type>'` (either quote, as the executor's tokenizer
 * reads both) on one of `expressionRoots`, the names the executor registers
 * the run context under. Anything else isn't read.
 */
function entryOnly(
  condition: unknown,
  expressionRoots: ReadonlySet<string>,
): WorkflowManualEntry | null {
  if (typeof condition !== 'string') return null;
  const match =
    /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*event_name\s*==\s*(['"])([a-z_]+)\2\s*$/.exec(
      condition,
    );
  const root = match?.[1];
  const type = match?.[3];
  if (root === undefined || type === undefined) return null;
  if (!IDENTIFIER.test(root) || !expressionRoots.has(root)) return null;
  return Object.prototype.hasOwnProperty.call(ENTRY_OF, type)
    ? (ENTRY_OF[type] ?? null)
    : null;
}

/**
 * How `pipeline` starts. `expressionRoots` are the identifiers the executor
 * puts the run context under (`canopy` and the brand's expression root).
 */
export function projectWorkflowTrigger(
  pipeline: Pipeline,
  expressionRoots: readonly string[],
): WorkflowTrigger {
  const types = getTriggerTypes(pipeline.on);
  const roots = new Set(expressionRoots);
  const stepEntries = new Map<string, WorkflowManualEntry>();
  const jobEntries = new Map<string, WorkflowManualEntry>();
  const entryReaders: {
    jobId: string;
    stepIndex?: number;
    name?: string;
  }[] = [];
  const entrySets: {
    jobId: string;
    stepIndex?: number;
    name?: string;
    entries: readonly WorkflowManualEntry[];
    rest?: string;
  }[] = [];
  const entryData: {
    jobId: string;
    stepIndex?: number;
    name?: string;
    entries: readonly WorkflowManualEntry[];
  }[] = [];
  const named = (name: unknown): { readonly name?: string } =>
    typeof name === 'string' ? { name } : {};
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    const jobEntry = entryOnly(job.if, roots);
    const jobShape = conditionShape(job.if, expressionRoots);
    const jobStartup = jobStartupContextUse(job, expressionRoots);
    const jobOutputs =
      job.max_iterations === 0
        ? null
        : jobOutputsContextUse(job, expressionRoots);
    if (jobEntry !== null) jobEntries.set(jobId, jobEntry);
    else if (jobShape.kind === 'filter') {
      const rest = readEntryCondition(job.if, expressionRoots)?.rest ?? null;
      entrySets.push({
        jobId,
        ...named(job.name),
        entries: jobShape.entries,
        ...(rest !== null ? { rest } : {}),
      });
    }
    if (
      jobShape.kind === 'context' ||
      jobStartup.unknown ||
      (jobOutputs?.unknown ?? false)
    )
      entryReaders.push({ jobId, ...named(job.name) });
    const steps: unknown = job.steps;
    const stepDataEntries = new Set<WorkflowManualEntry>();
    if (Array.isArray(steps)) {
      steps.forEach((step: unknown, index) => {
        if (typeof step !== 'object' || step === null) return;
        const stepName: unknown = 'name' in step ? step.name : undefined;
        const condition: unknown = 'if' in step ? step.if : undefined;
        const data = templateContextUse(step, expressionRoots, job.env);
        if (data.data.size > 0) {
          if (
            job.max_iterations !== 0 &&
            !conditionNeverRuns(condition, expressionRoots)
          )
            for (const entry of data.data) stepDataEntries.add(entry);
          entryData.push({
            jobId,
            stepIndex: index,
            ...named(stepName),
            entries: WORKFLOW_MANUAL_ENTRIES.filter((entry) =>
              data.data.has(entry),
            ),
          });
        }
        const entry = entryOnly(condition, roots);
        const shape = conditionShape(condition, expressionRoots);
        if (entry !== null)
          stepEntries.set(`step:${jobId}:${String(index)}`, entry);
        else if (shape.kind === 'filter') {
          const rest =
            readEntryCondition(condition, expressionRoots)?.rest ?? null;
          entrySets.push({
            jobId,
            stepIndex: index,
            ...named(stepName),
            entries: shape.entries,
            ...(rest !== null ? { rest } : {}),
          });
        }
        if (shape.kind === 'context' || data.unknown)
          entryReaders.push({ jobId, stepIndex: index, ...named(stepName) });
      });
    }
    const uncoveredJobData = WORKFLOW_MANUAL_ENTRIES.filter(
      (entry) =>
        (jobStartup.data.has(entry) ||
          (jobOutputs?.data.has(entry) ?? false)) &&
        !stepDataEntries.has(entry),
    );
    if (uncoveredJobData.length > 0)
      entryData.push({
        jobId,
        ...named(job.name),
        entries: uncoveredJobData,
      });
  }
  return {
    entries: WORKFLOW_MANUAL_ENTRIES.filter((entry) =>
      types.includes(TRIGGER_OF[entry]),
    ),
    fromWorkflow: types.includes('workflow'),
    stepEntries,
    jobEntries,
    entrySets,
    entryData,
    entryReaders,
  };
}

export type WorkflowTriggerRefusal =
  /** A workflow keeps at least one way to start. */
  | { readonly kind: 'no-entry' }
  /** Schedules start the workflow as a run, so Run stays on. */
  | { readonly kind: 'scheduled' }
  /** A worktree hook starts the workflow as a run, so Run stays on. */
  | { readonly kind: 'hooked' }
  /** What starts the workflow isn't known yet, so Run stays on. */
  | { readonly kind: 'starters-unknown' }
  /**
   * A step or job's condition reads which entry started the workflow in a
   * way the card can't follow, so no entry is turned off.
   */
  | {
      readonly kind: 'entry-read';
      readonly entry: WorkflowManualEntry;
      readonly jobId: string;
      readonly stepIndex?: number;
      readonly name?: string;
    }
  /**
   * Turning `entry` on would run a job or step whose templates read the event
   * data of `reads`, which `entry` doesn't supply (CAN-7836). `stepIndex` is
   * absent for a job.
   */
  | {
      readonly kind: 'entry-data';
      readonly entry: WorkflowManualEntry;
      readonly reads: WorkflowManualEntry;
      readonly jobId: string;
      readonly stepIndex?: number;
      readonly name?: string;
    }
  /**
   * The entry has inputs, which turning it off would delete: turning it
   * back on wouldn't bring them back.
   */
  | { readonly kind: 'entry-inputs'; readonly entry: WorkflowManualEntry }
  /**
   * A step or a job runs only for this entry, so turning it off would leave
   * it never running. `stepIndex` is absent for a job.
   */
  | {
      readonly kind: 'entry-used';
      readonly entry: WorkflowManualEntry;
      readonly jobId: string;
      readonly stepIndex?: number;
      readonly name?: string;
    };

export type WorkflowTriggerEditResult =
  | { readonly ok: true; readonly pipeline: Pipeline }
  | { readonly ok: false; readonly refusal: WorkflowTriggerRefusal };

/**
 * The entries each job can run from once `needs` is followed. The executor
 * skips a job with no `if:` when a job it needs didn't succeed, so such a
 * job runs only from entries every job it needs runs from too (CAN-7836).
 * Both sets also follow `needs` for standalone `success()`. An explicit
 * condition such as whitespace or `always() || success()` can bypass the
 * dependency gate. Refusals that keep an entry on read `sure`; checks on an
 * entry turning on read `maybe`. `unknown` names jobs below a job
 * whose condition the card can't follow.
 */
/** Whether `condition` is `success()` alone, with balanced outer parentheses. */
function isOnlySuccess(condition: string): boolean {
  let start = 0;
  let end = condition.length;
  const trim = (): void => {
    while (start < end && /\s/.test(condition.charAt(start))) start += 1;
    while (end > start && /\s/.test(condition.charAt(end - 1))) end -= 1;
  };
  trim();
  while (
    start + 1 < end &&
    condition.charAt(start) === '(' &&
    condition.charAt(end - 1) === ')'
  ) {
    start += 1;
    end -= 1;
    trim();
  }
  return /^success\s*\(\s*\)$/.test(condition.slice(start, end));
}

function isInputDefRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function entryInputDefs(
  pipeline: Pipeline,
  entry: WorkflowManualEntry,
): Readonly<Record<string, unknown>> {
  const triggerType = TRIGGER_OF[entry];
  const fromTrigger = getTriggerInputDefs(pipeline.on, triggerType);
  if (fromTrigger !== undefined) return fromTrigger;
  const topLevel: unknown =
    triggerType === 'dispatch' && 'inputs' in pipeline
      ? pipeline.inputs
      : undefined;
  return isInputDefRecord(topLevel) ? topLevel : {};
}

function entryInputCount(
  pipeline: Pipeline,
  entry: WorkflowManualEntry,
): number {
  return Object.keys(entryInputDefs(pipeline, entry)).length;
}

function inputValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length &&
      a.every((item, index) => inputValuesEqual(item, b[index]))
    );
  }
  if (isInputDefRecord(a) && isInputDefRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(
      (key, index) => key === bKeys[index] && inputValuesEqual(a[key], b[key]),
    );
  }
  return false;
}

function inputBoundsDiffer(
  priorDef: Readonly<Record<string, unknown>>,
  admittedDef: Readonly<Record<string, unknown>>,
  key: 'min' | 'max',
): boolean {
  const pVal = Object.prototype.hasOwnProperty.call(priorDef, key)
    ? priorDef[key]
    : undefined;
  const aVal = Object.prototype.hasOwnProperty.call(admittedDef, key)
    ? admittedDef[key]
    : undefined;
  if (pVal === undefined && aVal === undefined) return false;
  return (
    typeof pVal !== 'number' ||
    !Number.isFinite(pVal) ||
    typeof aVal !== 'number' ||
    !Number.isFinite(aVal) ||
    pVal !== aVal
  );
}

function inputOptionsDiffer(
  priorDef: Readonly<Record<string, unknown>>,
  admittedDef: Readonly<Record<string, unknown>>,
): boolean {
  const pOptions = Object.prototype.hasOwnProperty.call(priorDef, 'options')
    ? priorDef.options
    : undefined;
  const aOptions = Object.prototype.hasOwnProperty.call(admittedDef, 'options')
    ? admittedDef.options
    : undefined;
  if (pOptions === undefined && aOptions === undefined) return false;
  if (!Array.isArray(pOptions) || !Array.isArray(aOptions)) return true;
  if (pOptions.length === 0 || aOptions.length === 0) return true;
  const pSet = new Set<string>();
  for (const option of pOptions) {
    if (typeof option !== 'string' || option.length === 0 || pSet.has(option))
      return true;
    pSet.add(option);
  }
  const aSet = new Set<string>();
  for (const option of aOptions) {
    if (typeof option !== 'string' || option.length === 0 || aSet.has(option))
      return true;
    aSet.add(option);
  }
  if (pSet.size !== aSet.size) return true;
  for (const option of pSet) if (!aSet.has(option)) return true;
  return false;
}

/**
 * Whether `prior` and `admitted` differ in any execution-relevant trigger input
 * definition: declared keys, `type`, `required`, `default`, choice `options`,
 * or numeric `min`/`max` bounds. Because the executor enforces each entry's
 * constraints and projects resolved inputs into `inputs.*` and `INPUT_*`, any
 * difference on either side invalidates inferring that `admitted` evaluates
 * safely from `prior`.
 */
export function entryInputsDiffer(
  pipeline: Pipeline,
  prior: WorkflowManualEntry,
  admitted: WorkflowManualEntry,
): boolean {
  const priorDefs = entryInputDefs(pipeline, prior);
  const admittedDefs = entryInputDefs(pipeline, admitted);
  const priorKeys = Object.keys(priorDefs);
  const admittedKeys = Object.keys(admittedDefs);
  if (priorKeys.length !== admittedKeys.length) return true;
  if (priorKeys.length === 0) return false;
  for (const key of priorKeys) {
    if (!Object.prototype.hasOwnProperty.call(admittedDefs, key)) return true;
    const pDef = priorDefs[key];
    const aDef = admittedDefs[key];
    if (!isInputDefRecord(pDef) || !isInputDefRecord(aDef)) return true;
    const pRawType = pDef.type;
    const aRawType = aDef.type;
    if (
      (pRawType !== undefined && typeof pRawType !== 'string') ||
      (aRawType !== undefined && typeof aRawType !== 'string')
    )
      return true;
    if ((pRawType ?? 'string') !== (aRawType ?? 'string')) return true;
    const pRawReq = pDef.required;
    const aRawReq = aDef.required;
    if (
      (pRawReq !== undefined && typeof pRawReq !== 'boolean') ||
      (aRawReq !== undefined && typeof aRawReq !== 'boolean')
    )
      return true;
    if ((pRawReq === true) !== (aRawReq === true)) return true;
    const pDefault = Object.prototype.hasOwnProperty.call(pDef, 'default')
      ? pDef.default
      : undefined;
    const aDefault = Object.prototype.hasOwnProperty.call(aDef, 'default')
      ? aDef.default
      : undefined;
    if ((pDefault === undefined) !== (aDefault === undefined)) return true;
    if (pDefault !== undefined && !inputValuesEqual(pDefault, aDefault))
      return true;
    if (inputOptionsDiffer(pDef, aDef)) return true;
    if (inputBoundsDiffer(pDef, aDef, 'min')) return true;
    if (inputBoundsDiffer(pDef, aDef, 'max')) return true;
  }
  return false;
}

function jobNeeds(job: { readonly needs?: unknown }): readonly string[] {
  const needs: unknown = job.needs;
  if (typeof needs === 'string') return [needs];
  return Array.isArray(needs)
    ? needs.filter((id): id is string => typeof id === 'string')
    : [];
}

function jobOwnCanStopOnEntry(
  dep: Pipeline['jobs'][string],
  prior: WorkflowManualEntry,
  admitted: WorkflowManualEntry,
  expressionRoots: readonly string[],
  hasEntryInputs: boolean,
): boolean {
  const depIf: unknown = dep.if;
  if (
    typeof depIf === 'string' &&
    depIf.trim() !== '' &&
    !parsesAsCondition(depIf)
  )
    return true;
  const depShape = conditionShape(depIf, expressionRoots);
  const depOnlySuccess = typeof depIf === 'string' && isOnlySuccess(depIf);
  if (
    depShape.kind === 'context' ||
    (!depOnlySuccess && conditionGuard(depIf, expressionRoots) !== null)
  )
    return true;
  const depNever = conditionNeverRuns(depIf, expressionRoots);
  const depRunsOnPrior =
    !depNever &&
    (depShape.kind !== 'filter' || depShape.entries.includes(prior));
  const depRunsOnAdmitted =
    !depNever &&
    (depShape.kind !== 'filter' || depShape.entries.includes(admitted));
  if (depRunsOnPrior !== depRunsOnAdmitted) return true;
  if (!depRunsOnPrior) {
    return (
      jobConditionDefersMatrix(depIf) &&
      (jobHasStartupExpressions(dep) ||
        jobReadsInputs(dep) ||
        readsContext(jobMatrixContextUse(dep, expressionRoots)))
    );
  }
  if (
    jobHasStartupExpressions(dep) ||
    jobReadsInputs(dep) ||
    readsContext(jobStartupContextUse(dep, expressionRoots)) ||
    (dep.max_iterations !== 0 &&
      readsContext(jobOutputsContextUse(dep, expressionRoots)))
  )
    return true;
  if (dep.max_iterations === 0 || !Array.isArray(dep.steps)) return false;
  for (const step of dep.steps) {
    const runsOnPrior = stepCanStopOnEntry(step, prior, expressionRoots);
    const runsOnAdmitted = stepCanStopOnEntry(step, admitted, expressionRoots);
    if (runsOnPrior !== runsOnAdmitted) return true;
    if (!runsOnPrior) continue;
    if (hasEntryInputs) return true;
    const stepIf: unknown =
      typeof step === 'object' && step !== null && 'if' in step
        ? step.if
        : undefined;
    if (
      typeof stepIf === 'string' &&
      stepIf.trim() !== '' &&
      !parsesAsCondition(stepIf)
    )
      return true;
    const shape = conditionShape(stepIf, expressionRoots);
    const stepUses: unknown =
      typeof step === 'object' && step !== null && 'uses' in step
        ? step.uses
        : undefined;
    if (
      shape.kind === 'context' ||
      conditionGuard(stepIf, expressionRoots) !== null ||
      stepUses === 'builtin/run-pipeline' ||
      (typeof step === 'object' &&
        step !== null &&
        (stepReadsInputs(step) ||
          readsContext(templateContextUse(step, expressionRoots, dep.env))))
    )
      return true;
  }
  return false;
}

interface AncestorStopFrame {
  readonly id: string;
  readonly deps: readonly string[];
  nextDep: number;
  hitCycle: boolean;
}

/**
 * Whether any `needs` ancestor of `jobId` executes differently between `prior`
 * and `admitted` or can stop on `prior` without establishing equivalent
 * reachability for `admitted`—including differing job/step entry reachability,
 * plain guarded steps, context-shaped steps, and context-reading templates or
 * job expressions.
 */
export function gatedAncestorCanStopOnEntry(
  pipeline: Pipeline,
  jobId: string,
  prior: WorkflowManualEntry,
  admitted: WorkflowManualEntry,
  expressionRoots: readonly string[],
  depMemo?: Map<string, boolean>,
): boolean {
  const root = pipeline.jobs[jobId];
  if (root === undefined) return false;
  // The executor projects declared trigger inputs into every step as INPUT_*
  // env vars, and top-level `pipeline.inputs` applies only to `dispatch`.
  const hasEntryInputs =
    entryInputCount(pipeline, prior) > 0 ||
    entryInputCount(pipeline, admitted) > 0;
  const memo = depMemo ?? new Map<string, boolean>();
  const resolveDep = (startId: string): boolean => {
    const startKey = `${startId}:${prior}:${admitted}`;
    const initial = memo.get(startKey);
    if (initial !== undefined) return initial;
    const visiting = new Set<string>();
    const stack: AncestorStopFrame[] = [];
    let lastResult = false;
    let lastHitCycle = false;

    const pushDep = (id: string): boolean => {
      const key = `${id}:${prior}:${admitted}`;
      const cached = memo.get(key);
      if (cached !== undefined) {
        lastResult = cached;
        lastHitCycle = false;
        return false;
      }
      if (visiting.has(id)) {
        lastResult = false;
        lastHitCycle = true;
        return false;
      }
      const dep = pipeline.jobs[id];
      if (dep === undefined) {
        lastResult = false;
        lastHitCycle = false;
        return false;
      }
      if (
        jobOwnCanStopOnEntry(
          dep,
          prior,
          admitted,
          expressionRoots,
          hasEntryInputs,
        )
      ) {
        memo.set(key, true);
        lastResult = true;
        lastHitCycle = false;
        return false;
      }
      visiting.add(id);
      stack.push({ id, deps: jobNeeds(dep), nextDep: 0, hitCycle: false });
      return true;
    };

    if (!pushDep(startId)) return lastResult;

    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame === undefined) break;
      if (frame.nextDep > 0) {
        if (lastResult) {
          memo.set(`${frame.id}:${prior}:${admitted}`, true);
          visiting.delete(frame.id);
          stack.pop();
          lastHitCycle = false;
          continue;
        }
        if (lastHitCycle) frame.hitCycle = true;
      }
      if (frame.nextDep < frame.deps.length) {
        const nextId = frame.deps[frame.nextDep];
        frame.nextDep += 1;
        if (nextId !== undefined) pushDep(nextId);
        else {
          lastResult = false;
          lastHitCycle = false;
        }
        continue;
      }
      if (!frame.hitCycle) memo.set(`${frame.id}:${prior}:${admitted}`, false);
      visiting.delete(frame.id);
      stack.pop();
      lastResult = false;
      lastHitCycle = frame.hitCycle;
    }
    return lastResult;
  };

  for (const depId of jobNeeds(root)) {
    if (resolveDep(depId)) return true;
  }
  return false;
}

/**
 * The first event payload in `reads` that `entry` lacks when no single
 * reachable prior entry in `priorRuns` has the same availability for every
 * payload in `reads` (and no gated ancestor can stop `prior` differently).
 */
export function firstUncoveredPayloadRead(
  reads: ReadonlySet<WorkflowManualEntry>,
  entry: WorkflowManualEntry,
  priorRuns: readonly WorkflowManualEntry[],
  ancestorBlocked: (prior: WorkflowManualEntry) => boolean,
): WorkflowManualEntry | undefined {
  let missing: WorkflowManualEntry | undefined;
  for (const needed of reads) {
    if (needed !== entry) {
      missing = needed;
      break;
    }
  }
  if (missing === undefined) return undefined;
  const covered = priorRuns.some((other) => {
    for (const needed of reads)
      if ((other === needed) !== (entry === needed)) return false;
    return !ancestorBlocked(other);
  });
  return covered ? undefined : missing;
}

export function workflowJobReach(
  pipeline: Pipeline,
  expressionRoots: readonly string[],
): {
  readonly sure: ReadonlyMap<string, readonly WorkflowManualEntry[]>;
  readonly maybe: ReadonlyMap<string, readonly WorkflowManualEntry[]>;
  readonly unknown: ReadonlySet<string>;
  readonly guarded: ReadonlySet<string>;
} {
  const sure = new Map<string, readonly WorkflowManualEntry[]>();
  const maybe = new Map<string, readonly WorkflowManualEntry[]>();
  const unknown = new Set<string>();
  const guarded = new Set<string>();
  const visiting = new Set<string>();
  const neededBy = (job: { readonly needs?: unknown }): string[] => {
    const needs: unknown = job.needs;
    if (typeof needs === 'string') return [needs];
    return Array.isArray(needs)
      ? needs.filter((id): id is string => typeof id === 'string')
      : [];
  };
  const visit = (rootId: string): void => {
    if (sure.has(rootId)) return;
    const stack: { readonly jobId: string; expanded: boolean }[] = [
      { jobId: rootId, expanded: false },
    ];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame === undefined) break;
      const { jobId } = frame;
      if (!frame.expanded) {
        if (sure.has(jobId) || visiting.has(jobId)) {
          stack.pop();
          continue;
        }
        const job = pipeline.jobs[jobId];
        if (job === undefined) {
          stack.pop();
          continue;
        }
        visiting.add(jobId);
        frame.expanded = true;
        const deps = neededBy(job);
        for (let i = deps.length - 1; i >= 0; i -= 1) {
          const needed = deps[i];
          if (
            needed !== undefined &&
            !sure.has(needed) &&
            !visiting.has(needed)
          )
            stack.push({ jobId: needed, expanded: false });
        }
        continue;
      }
      stack.pop();
      const job = pipeline.jobs[jobId];
      if (job === undefined) {
        visiting.delete(jobId);
        continue;
      }
      const condition: unknown = job.if;
      const shape = conditionShape(condition, expressionRoots);
      const own = conditionNeverRuns(condition, expressionRoots)
        ? []
        : shape.kind === 'filter'
          ? shape.entries
          : WORKFLOW_MANUAL_ENTRIES;
      let sureFrom = own;
      let maybeFrom = own;
      // `success()` alone asks for what no condition gets by default.
      const onlySuccess =
        typeof condition === 'string' && isOnlySuccess(condition);
      const gated = !condition || onlySuccess;
      let isGuarded =
        (!onlySuccess && conditionGuard(condition, expressionRoots) !== null) ||
        jobHasStartupExpressions(job);
      let hasUnknownDep = false;
      for (const needed of neededBy(job)) {
        if (!gated) continue;
        if (pipeline.jobs[needed]?.max_iterations === 0) {
          sureFrom = [];
          maybeFrom = [];
          continue;
        }
        if (guarded.has(needed)) isGuarded = true;
        if (unknown.has(needed) || entryShapeUnknown(needed))
          hasUnknownDep = true;
        const neededSure = sure.get(needed) ?? WORKFLOW_MANUAL_ENTRIES;
        sureFrom = sureFrom.filter((entry) => neededSure.includes(entry));
        const neededMaybe = maybe.get(needed) ?? WORKFLOW_MANUAL_ENTRIES;
        maybeFrom = maybeFrom.filter((entry) => neededMaybe.includes(entry));
      }
      if (isGuarded) guarded.add(jobId);
      if (hasUnknownDep && maybeFrom.length > 0) unknown.add(jobId);
      visiting.delete(jobId);
      sure.set(jobId, sureFrom);
      maybe.set(jobId, maybeFrom);
    }
  };
  const entryShapeUnknown = (jobId: string): boolean =>
    conditionShape(pipeline.jobs[jobId]?.if, expressionRoots).kind ===
    'context';
  for (const jobId of Object.keys(pipeline.jobs)) visit(jobId);
  return { sure, maybe, unknown, guarded };
}

/**
 * Sets the manual entries `pipeline` starts from, writing only `on:` and
 * keeping `workflow` as it is. `scheduled` says schedules or automations
 * start it, and `hooked` that worktree hooks do: both start it as a run,
 * and fail without one, so Run can't go while they exist.
 */
export function setManualEntries(
  pipeline: Pipeline,
  entries: readonly WorkflowManualEntry[],
  {
    scheduled,
    hooked = false,
    startersKnown = true,
    expressionRoots,
  }: {
    readonly scheduled: boolean;
    readonly hooked?: boolean;
    /**
     * Whether the schedules and hooks above are loaded: until they are, no
     * edit can show that nothing needs Run.
     */
    readonly startersKnown?: boolean;
    readonly expressionRoots: readonly string[];
  },
): WorkflowTriggerEditResult {
  const current = projectWorkflowTrigger(pipeline, expressionRoots);
  const next = new Set(entries);
  if (next.size === 0 && !current.fromWorkflow)
    return { ok: false, refusal: { kind: 'no-entry' } };
  const dropsRun = current.entries.includes('run') && !next.has('run');
  if (dropsRun && scheduled)
    return { ok: false, refusal: { kind: 'scheduled' } };
  if (dropsRun && hooked) return { ok: false, refusal: { kind: 'hooked' } };
  if (dropsRun && !startersKnown)
    return { ok: false, refusal: { kind: 'starters-unknown' } };
  const dropped = (entry: WorkflowManualEntry): boolean =>
    !next.has(entry) && current.entries.includes(entry);
  const reach = workflowJobReach(pipeline, expressionRoots);
  const jobDisabled = (jobId: string): boolean =>
    (reach.maybe.get(jobId)?.length ?? 0) === 0;
  const jobStepsDisabled = (jobId: string): boolean =>
    jobDisabled(jobId) || pipeline.jobs[jobId]?.max_iterations === 0;
  const stepDisabled = (jobId: string, stepIndex: number): boolean => {
    if (jobStepsDisabled(jobId)) return true;
    const step: unknown = pipeline.jobs[jobId]?.steps[stepIndex];
    if (typeof step !== 'object' || step === null) return true;
    const condition: unknown = 'if' in step ? step.if : undefined;
    return conditionNeverRuns(condition, expressionRoots);
  };
  // A condition that reads the entry some other way may need any entry, or
  // keep a step off one, so no entry turns on or off around it.
  const changedEntry = WORKFLOW_MANUAL_ENTRIES.find(
    (entry) =>
      dropped(entry) || (next.has(entry) && !current.entries.includes(entry)),
  );
  const reader = current.entryReaders.find((item) =>
    item.stepIndex === undefined
      ? !jobDisabled(item.jobId)
      : !stepDisabled(item.jobId, item.stepIndex),
  );
  if (changedEntry !== undefined && reader !== undefined)
    return {
      ok: false,
      refusal: { kind: 'entry-read', entry: changedEntry, ...reader },
    };
  for (const [jobId, entry] of current.jobEntries) {
    if (!dropped(entry) || jobDisabled(jobId)) continue;
    const name: unknown = pipeline.jobs[jobId]?.name;
    return {
      ok: false,
      refusal: {
        kind: 'entry-used',
        entry,
        jobId,
        ...(typeof name === 'string' ? { name } : {}),
      },
    };
  }
  for (const [key, entry] of current.stepEntries) {
    if (!dropped(entry)) continue;
    const [, jobId = '', index = '0'] = key.split(':');
    const stepIndex = Number(index);
    if (stepDisabled(jobId, stepIndex)) continue;
    const name: unknown = pipeline.jobs[jobId]?.steps[stepIndex]?.name;
    return {
      ok: false,
      refusal: {
        kind: 'entry-used',
        entry,
        jobId,
        stepIndex,
        ...(typeof name === 'string' ? { name } : {}),
      },
    };
  }
  // A step or job filtered to several entries keeps running while any of
  // them stays on.
  for (const { entries: from, ...where } of current.entrySets) {
    const disabled =
      where.stepIndex === undefined
        ? jobDisabled(where.jobId)
        : stepDisabled(where.jobId, where.stepIndex);
    if (disabled) continue;
    if (from.some((entry) => next.has(entry))) continue;
    const entry = from.find(dropped);
    if (entry === undefined) continue;
    return { ok: false, refusal: { kind: 'entry-used', entry, ...where } };
  }
  // A job or step runs only from an entry that its job's filter, its own and
  // the event data its templates read all allow (CAN-7836). Turning the last
  // of those off leaves it never running; turning on an entry that reaches it
  // must supply that data. In a child-callable workflow, nested runs forward
  // the parent's event payload regardless of the child's declared triggers,
  // while `event_name` only matches a trigger the child still declares—so
  // turn-off enforces explicit entry-name filters, not event-payload reads.
  const entrySetByKey = new Map<string, readonly WorkflowManualEntry[]>();
  for (const set of current.entrySets) {
    const key =
      set.stepIndex === undefined
        ? `job:${set.jobId}`
        : `step:${set.jobId}:${String(set.stepIndex)}`;
    entrySetByKey.set(key, set.entries);
  }
  const filters = (
    jobId: string,
    stepIndex?: number,
  ): readonly WorkflowManualEntry[] => {
    const single =
      stepIndex === undefined
        ? current.jobEntries.get(jobId)
        : current.stepEntries.get(`step:${jobId}:${String(stepIndex)}`);
    if (single !== undefined) return [single];
    const key =
      stepIndex === undefined
        ? `job:${jobId}`
        : `step:${jobId}:${String(stepIndex)}`;
    return entrySetByKey.get(key) ?? WORKFLOW_MANUAL_ENTRIES;
  };
  const currentSet = new Set(current.entries);
  const droppedLastEntry = (
    allowed: readonly WorkflowManualEntry[],
    use: ContextUse,
    where: {
      readonly jobId: string;
      readonly stepIndex?: number;
      readonly name?: string;
    },
  ): WorkflowTriggerRefusal | null => {
    const payloadData = use.data;
    // In a child-callable workflow, `resolveChildEventName` forwards a parent
    // event only while the child declares it, falling back to `dispatch` when
    // Run is declared or `workflow` otherwise. Reject any trigger change that
    // alters whether an explicit filter matches any parent invocation, or that
    // remaps a parent event reaching a job/step that reads `event_name`.
    if (current.fromWorkflow) {
      const unfiltered = allowed.length === WORKFLOW_MANUAL_ENTRIES.length;
      for (const parent of CHILD_PARENT_EVENTS) {
        const before = childEventForParent(parent, currentSet);
        const after = childEventForParent(parent, next);
        if (before === after) continue;
        const matchedBefore =
          unfiltered || (before !== 'workflow' && allowed.includes(before));
        const matchedAfter =
          unfiltered || (after !== 'workflow' && allowed.includes(after));
        const changed =
          before !== 'workflow' && dropped(before)
            ? before
            : after !== 'workflow' && next.has(after) && !currentSet.has(after)
              ? after
              : (changedEntry ?? 'run');
        if (matchedBefore !== matchedAfter) {
          if (matchedBefore && before !== 'workflow' && dropped(before))
            return { kind: 'entry-used', entry: before, ...where };
          return { kind: 'entry-read', entry: changed, ...where };
        }
        if (matchedBefore && use.eventName)
          return { kind: 'entry-read', entry: changed, ...where };
      }
    }
    if (
      (!current.fromWorkflow ||
        allowed.length < WORKFLOW_MANUAL_ENTRIES.length) &&
      allowed.some((entry) => current.entries.includes(entry)) &&
      !allowed.some((entry) => next.has(entry))
    )
      return {
        kind: 'entry-used',
        entry: allowed.find(dropped) ?? allowed[0] ?? 'run',
        ...where,
      };
    if (!current.fromWorkflow && payloadData.size > 0) {
      const withData = allowed.filter((entry) => payloadData.has(entry));
      if (
        withData.some((entry) => current.entries.includes(entry)) &&
        !withData.some((entry) => next.has(entry))
      )
        return {
          kind: 'entry-used',
          entry: withData.find(dropped) ?? withData[0] ?? 'run',
          ...where,
        };
    }
    return null;
  };
  const hasTurnedOn = WORKFLOW_MANUAL_ENTRIES.some(
    (entry) => next.has(entry) && !current.entries.includes(entry),
  );
  const ancestorBlocksCache = new Map<string, boolean>();
  const ancestorDepMemo = new Map<string, boolean>();
  const ancestorBlocks = (
    jobId: string,
    prior: WorkflowManualEntry,
    admitted: WorkflowManualEntry,
  ): boolean => {
    const key = `${jobId}:${prior}:${admitted}`;
    const cached = ancestorBlocksCache.get(key);
    if (cached !== undefined) return cached;
    const value = gatedAncestorCanStopOnEntry(
      pipeline,
      jobId,
      prior,
      admitted,
      expressionRoots,
      ancestorDepMemo,
    );
    ancestorBlocksCache.set(key, value);
    return value;
  };
  for (const [jobId, job] of Object.entries(pipeline.jobs)) {
    const jobName: unknown = job.name;
    const jobWhere = {
      jobId,
      ...(typeof jobName === 'string' ? { name: jobName } : {}),
    };
    // When `job.if` references physical-job context (`job` or `matrix`), the
    // executor expands `strategy.matrix` before evaluating `job.if`.
    if (jobConditionDefersMatrix(job.if)) {
      const jobMatrix = jobMatrixContextUse(job, expressionRoots);
      if (
        (jobMatrix.unknown || (current.fromWorkflow && jobMatrix.eventName)) &&
        changedEntry !== undefined
      )
        return {
          ok: false,
          refusal: { kind: 'entry-read', entry: changedEntry, ...jobWhere },
        };
      if (!current.fromWorkflow && jobMatrix.data.size > 0) {
        const matrixNeeds = WORKFLOW_MANUAL_ENTRIES.filter((entry) =>
          jobMatrix.data.has(entry),
        );
        if (
          matrixNeeds.some((entry) => current.entries.includes(entry)) &&
          !matrixNeeds.some((entry) => next.has(entry))
        )
          return {
            ok: false,
            refusal: {
              kind: 'entry-used',
              entry: matrixNeeds.find(dropped) ?? matrixNeeds[0] ?? 'run',
              ...jobWhere,
            },
          };
      }
      if (hasTurnedOn && readsContext(jobMatrix)) {
        for (const entry of WORKFLOW_MANUAL_ENTRIES) {
          if (!next.has(entry) || current.entries.includes(entry)) continue;
          if (jobMatrix.unknown || jobMatrix.eventName)
            return {
              ok: false,
              refusal: { kind: 'entry-read', entry, ...jobWhere },
            };
          const reads = firstUncoveredPayloadRead(
            jobMatrix.data,
            entry,
            current.entries,
            (other) =>
              entryInputsDiffer(pipeline, other, entry) ||
              ancestorBlocks(jobId, other, entry),
          );
          if (reads !== undefined)
            return {
              ok: false,
              refusal: { kind: 'entry-data', entry, reads, ...jobWhere },
            };
        }
      }
    }
    if (jobDisabled(jobId)) continue;
    const jobSure = filters(jobId).filter(
      (entry) => reach.sure.get(jobId)?.includes(entry) ?? true,
    );
    const jobMaybe = filters(jobId).filter(
      (entry) => reach.maybe.get(jobId)?.includes(entry) ?? true,
    );
    // The executor evaluates job startup fields (`env`, `name`,
    // `max_iterations`, `continue_on_error`, and `strategy.matrix`) before
    // any step runs or `max_iterations === 0` skips them.
    const jobStartup = jobStartupContextUse(job, expressionRoots);
    const jobDropped = droppedLastEntry(jobSure, jobStartup, jobWhere);
    if (jobDropped !== null) return { ok: false, refusal: jobDropped };
    const jobGuarded = reach.guarded.has(jobId);
    if (hasTurnedOn && readsContext(jobStartup)) {
      const jobRuns = jobGuarded
        ? []
        : jobSure.filter((entry) => current.entries.includes(entry));
      for (const entry of jobMaybe) {
        if (!next.has(entry) || current.entries.includes(entry)) continue;
        if (jobStartup.unknown || jobStartup.eventName)
          return {
            ok: false,
            refusal: { kind: 'entry-read', entry, ...jobWhere },
          };
        const reads = firstUncoveredPayloadRead(
          jobStartup.data,
          entry,
          jobRuns,
          (other) =>
            entryInputsDiffer(pipeline, other, entry) ||
            ancestorBlocks(jobId, other, entry),
        );
        if (reads !== undefined)
          return {
            ok: false,
            refusal: { kind: 'entry-data', entry, reads, ...jobWhere },
          };
      }
    }
    if (jobStepsDisabled(jobId)) continue;
    const blockedByPrev: Record<WorkflowManualEntry, boolean> = {
      run: false,
      'approved-plan': false,
      'new-task': false,
    };
    const steps: unknown = job.steps;
    if (Array.isArray(steps)) {
      for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
        const step: unknown = steps[stepIndex];
        if (typeof step !== 'object' || step === null) continue;
        const condition: unknown = 'if' in step ? step.if : undefined;
        if (conditionNeverRuns(condition, expressionRoots)) continue;
        const stepFilter = filters(jobId, stepIndex);
        // Entries it's sure to run from keep it running; any it may run from
        // must give it what it reads.
        const reaches = stepFilter.filter((entry) => jobSure.includes(entry));
        const mayReach = stepFilter.filter((entry) => jobMaybe.includes(entry));
        const data = templateContextUse(step, expressionRoots, job.env);
        const name: unknown = 'name' in step ? step.name : undefined;
        const where = {
          jobId,
          stepIndex,
          ...(typeof name === 'string' ? { name } : {}),
        };
        const stepDropped = droppedLastEntry(reaches, data, where);
        if (stepDropped !== null) return { ok: false, refusal: stepDropped };
        if (hasTurnedOn) {
          const addedEntries = mayReach.filter(
            (entry) => next.has(entry) && !current.entries.includes(entry),
          );
          if (addedEntries.length > 0 && readsContext(data)) {
            // A run carries only its own entry's event data. Where the step
            // already runs unconditionally from an entry without some data (with
            // no earlier step that can stop the job on that entry), it already
            // meets that data missing, and another such entry changes nothing it
            // reads.
            const runs =
              jobGuarded ||
              data.data.size === 0 ||
              conditionGuard(condition, expressionRoots) !== null
                ? []
                : reaches.filter(
                    (entry) =>
                      current.entries.includes(entry) && !blockedByPrev[entry],
                  );
            for (const entry of addedEntries) {
              if (data.unknown || data.eventName)
                return {
                  ok: false,
                  refusal: { kind: 'entry-read', entry, ...where },
                };
              const reads = firstUncoveredPayloadRead(
                data.data,
                entry,
                runs,
                (other) =>
                  blockedByPrev[entry] ||
                  entryInputsDiffer(pipeline, other, entry) ||
                  ancestorBlocks(jobId, other, entry),
              );
              if (reads !== undefined)
                return {
                  ok: false,
                  refusal: { kind: 'entry-data', entry, reads, ...where },
                };
            }
          }
          if (!jobGuarded) {
            for (const entry of WORKFLOW_MANUAL_ENTRIES) {
              if (
                !blockedByPrev[entry] &&
                stepCanStopOnEntry(step, entry, expressionRoots)
              )
                blockedByPrev[entry] = true;
            }
          }
        }
      }
    }
    const jobOutputs = jobOutputsContextUse(job, expressionRoots);
    if (readsContext(jobOutputs)) {
      const outputsDropped = droppedLastEntry(jobSure, jobOutputs, jobWhere);
      if (outputsDropped !== null)
        return { ok: false, refusal: outputsDropped };
      if (hasTurnedOn) {
        const outputRuns = jobGuarded
          ? []
          : jobSure.filter(
              (entry) =>
                current.entries.includes(entry) && !blockedByPrev[entry],
            );
        for (const entry of jobMaybe) {
          if (!next.has(entry) || current.entries.includes(entry)) continue;
          if (jobOutputs.unknown || jobOutputs.eventName)
            return {
              ok: false,
              refusal: { kind: 'entry-read', entry, ...jobWhere },
            };
          const reads = firstUncoveredPayloadRead(
            jobOutputs.data,
            entry,
            outputRuns,
            (other) =>
              blockedByPrev[entry] ||
              entryInputsDiffer(pipeline, other, entry) ||
              ancestorBlocks(jobId, other, entry),
          );
          if (reads !== undefined)
            return {
              ok: false,
              refusal: { kind: 'entry-data', entry, reads, ...jobWhere },
            };
        }
      }
    }
  }
  for (const entry of WORKFLOW_MANUAL_ENTRIES)
    if (
      dropped(entry) &&
      Object.keys(getTriggerInputDefs(pipeline.on, TRIGGER_OF[entry]) ?? {})
        .length > 0
    )
      return { ok: false, refusal: { kind: 'entry-inputs', entry } };
  const types: PipelineTriggerType[] = WORKFLOW_MANUAL_ENTRIES.filter((entry) =>
    next.has(entry),
  ).map((entry) => TRIGGER_OF[entry]);
  if (current.fromWorkflow) types.push('workflow');
  const unchanged =
    current.entries.length === next.size &&
    current.entries.every((entry) => next.has(entry));
  if (unchanged) return { ok: true, pipeline };
  return {
    ok: true,
    pipeline: {
      ...pipeline,
      on: setTriggerTypes(pipeline.on ?? 'dispatch', types),
    },
  };
}

/**
 * What a workflow's manual entries ask for (CAN-7836 phase 07, Asks for),
 * read from `on:`: one list while every entry asks exactly the same, a list
 * per entry once they differ, or held when Run's inputs are the top-level
 * `inputs` (which `on.dispatch.inputs` would replace), edited elsewhere.
 */
export type WorkflowAsksFor =
  | { readonly kind: 'held' }
  | {
      readonly kind: 'shared';
      readonly entries: readonly WorkflowManualEntry[];
      readonly inputs: Readonly<Record<string, unknown>> | undefined;
    }
  | {
      readonly kind: 'per-entry';
      readonly lists: readonly {
        readonly entry: WorkflowManualEntry;
        readonly inputs: Readonly<Record<string, unknown>> | undefined;
      }[];
    };

function isPipelineInputDef(value: unknown): value is PipelineInputDef {
  return isInputDefRecord(value);
}

function manualEntriesOf(pipeline: Pipeline): WorkflowManualEntry[] {
  const types = getTriggerTypes(pipeline.on);
  return WORKFLOW_MANUAL_ENTRIES.filter((entry) =>
    types.includes(TRIGGER_OF[entry]),
  );
}

/** An entry's own `on.<type>.inputs`, as written. */
function ownEntryInputs(
  pipeline: Pipeline,
  entry: WorkflowManualEntry,
): Readonly<Record<string, unknown>> | undefined {
  const inputs: unknown = getTriggerInputDefs(pipeline.on, TRIGGER_OF[entry]);
  return isInputDefRecord(inputs) && Object.keys(inputs).length > 0
    ? inputs
    : undefined;
}

export function readWorkflowAsksFor(pipeline: Pipeline): WorkflowAsksFor {
  const entries = manualEntriesOf(pipeline);
  // Run's inputs from the top level: `entryInputDefs` reads them, and an
  // `on.dispatch.inputs` written here would replace them.
  if (
    entries.includes('run') &&
    ownEntryInputs(pipeline, 'run') === undefined &&
    Object.keys(entryInputDefs(pipeline, 'run')).length > 0
  )
    return { kind: 'held' };
  const lists = entries.map((entry) => ({
    entry,
    inputs: ownEntryInputs(pipeline, entry),
  }));
  // Exactly the same, order included: equal lists are written alike.
  const [first] = lists;
  if (
    first !== undefined &&
    lists.every(
      (list) => JSON.stringify(list.inputs) === JSON.stringify(first.inputs),
    )
  )
    return { kind: 'shared', entries, inputs: first.inputs };
  return { kind: 'per-entry', lists };
}

/**
 * Writes what `target` asks for: one entry's `on.<type>.inputs`, or every
 * enabled entry's alike for `all`, through `setTriggerInputDefs`. Only
 * `on:` changes, and an unchanged list returns the workflow as it is.
 */
export function setWorkflowAsksFor(
  pipeline: Pipeline,
  target: 'all' | WorkflowManualEntry,
  inputs: Readonly<Record<string, unknown>> | undefined,
): Pipeline {
  // Setup writes each input's definition as an object; the definitions are
  // checked as any `on:` is when the workflow is saved.
  // Built from entries, so an input named `__proto__` stays an input.
  const defs: Record<string, PipelineInputDef> = Object.fromEntries(
    Object.entries(inputs ?? {}).filter(
      (entry): entry is [string, PipelineInputDef] =>
        isPipelineInputDef(entry[1]),
    ),
  );
  const entries =
    target === 'all'
      ? manualEntriesOf(pipeline)
      : manualEntriesOf(pipeline).filter((entry) => entry === target);
  const normalized = Object.keys(defs).length > 0 ? defs : undefined;
  let on = pipeline.on;
  for (const entry of entries) {
    if (
      JSON.stringify(ownEntryInputs({ ...pipeline, on }, entry)) ===
      JSON.stringify(normalized)
    )
      continue;
    on = setTriggerInputDefs(
      on,
      TRIGGER_OF[entry],
      normalized === undefined ? undefined : { ...normalized },
    );
  }
  return on === pipeline.on ? pipeline : { ...pipeline, on };
}
