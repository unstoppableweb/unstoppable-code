/**
 * The workflow designer's structural edits (CAN-4224 phase 02): insert,
 * remove and move a step within a job, and set a step's ID. Each edit is pure
 * and either returns the edited pipeline, or refuses it with the input
 * unchanged.
 *
 * The reference-integrity check keeps every step reference resolving to the
 * same step. Within a job, steps read each other through `steps.<id>`, and the
 * job's outputs publish those reads to other jobs. An edit that would change
 * which step a read resolves to, or whether it resolves at all, is refused.
 * The designer never rewrites an expression to make an edit fit.
 */
import { normalizeNeeds, type Job, type Pipeline, type Step } from './document';
import { assignStepIds } from './normalize-pipeline';
import {
  conditionGuard,
  conditionNeverRuns,
  conditionShape,
  isSettingsConditionLocked,
  literalWithKeys,
  parsesAsCondition,
  readStepCondition,
  stepCanStopOnEntry,
  templateContextUse,
  templateExpressions,
} from './workflow-designer-conditions';
import {
  WORKFLOW_MANUAL_ENTRIES,
  firstUncoveredPayloadRead,
  gatedAncestorCanStopOnEntry,
  entryInputsDiffer,
  projectWorkflowTrigger,
  workflowJobReach,
  type WorkflowManualEntry,
} from './workflow-designer-trigger';

export { literalWithKeys } from './workflow-designer-conditions';
import {
  projectWorkflowStack,
  workflowStackEditableKeys,
} from './workflow-designer';
import type { WorkflowPathLabelProblem } from './workflow-designer-split';

/** Something that reads a step, named for a refusal message. */
export type WorkflowDesignerReader =
  | {
      readonly kind: 'step';
      readonly stepIndex: number;
      readonly name?: string;
      readonly id?: string;
    }
  | { readonly kind: 'output'; readonly key: string }
  /** A pipeline dependency scoped to steps by their IDs. */
  | { readonly kind: 'dependency'; readonly id: string }
  /** A split's path, whose job reads what the router's job publishes. */
  | { readonly kind: 'path'; readonly label: string };

export type WorkflowDesignerRefusal =
  /** The job is shown read-only, or the position doesn't exist. */
  | { readonly kind: 'not-editable' }
  /** A step ID that the executor would reject. */
  | { readonly kind: 'invalid-id' }
  /** Another step in the job already has the ID. */
  | { readonly kind: 'duplicate-id' }
  /** The edit would change what `reader` reads. */
  | { readonly kind: 'reads'; readonly reader: WorkflowDesignerReader }
  /**
   * The edit would change which steps run before a step `reader` reads, or
   * their order, so a failure or the environment they write could change
   * what it gets.
   */
  | { readonly kind: 'order'; readonly reader: WorkflowDesignerReader }
  /**
   * The edit would change which steps run before `reader`, a step whose
   * condition checks whether earlier steps failed.
   */
  | { readonly kind: 'outcomes'; readonly reader: WorkflowDesignerReader }
  /** A path label the router or the guard can't carry. */
  | { readonly kind: 'path-label'; readonly problem: WorkflowPathLabelProblem }
  /** A split keeps at least two paths; Remove split removes them all. */
  | { readonly kind: 'too-few-paths' }
  /** The edit would make the workflow larger than the designer shows. */
  | { readonly kind: 'too-large' }
  /** A new condition reads a step that runs at or after the step. */
  | { readonly kind: 'reads-later'; readonly id: string }
  /** A new condition reads a step the job doesn't have. */
  | { readonly kind: 'reads-missing'; readonly id: string }
  /** A new condition reads a job the step's job doesn't wait for. */
  | { readonly kind: 'reads-other-job'; readonly jobId: string }
  /** A new condition reads steps or jobs by a computed name. */
  | { readonly kind: 'computed-read' }
  /** A new entry filter names an entry the workflow doesn't start from. */
  | { readonly kind: 'entry-off'; readonly entry: WorkflowManualEntry }
  /**
   * Widening the step's entries would run it from `entry`, which doesn't
   * supply the event data the step reads from `reads`.
   */
  | {
      readonly kind: 'entry-data';
      readonly entry: WorkflowManualEntry;
      readonly reads: WorkflowManualEntry;
    }
  /**
   * Another workflow can start this one, and a child run carries its
   * parent's event, so an entry filter can't tell the two apart.
   */
  | { readonly kind: 'entry-from-workflow' }
  /** The new condition isn't one the executor can parse. */
  | { readonly kind: 'unparsed' }
  /**
   * The condition, before or after, or its job's, reads the run context in
   * a way Settings doesn't write, so it isn't checked here: it's edited in
   * YAML.
   */
  | { readonly kind: 'context' }
  /**
   * Another workflow can start this one, and its runs may not carry the
   * event data from `reads` the step reads.
   */
  | {
      readonly kind: 'entry-data-workflow';
      readonly reads: WorkflowManualEntry;
    }
  /**
   * The new entry filter shares no entry with the step's job's own filter,
   * so the step would never run.
   */
  | {
      readonly kind: 'entry-job';
      readonly jobId: string;
      readonly name?: string;
      readonly entries: readonly WorkflowManualEntry[];
    };

export type WorkflowDesignerEditResult =
  | {
      readonly ok: true;
      readonly pipeline: Pipeline;
      /** Where the edited step now is, when one remains. */
      readonly stepIndex?: number;
    }
  | { readonly ok: false; readonly refusal: WorkflowDesignerRefusal };

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NUMBER_AT = /\d+(?:\.\d+)?/y;
const IDENTIFIER_AT = /[A-Za-z_][A-Za-z0-9_]*/y;

// ---------------------------------------------------------------------------
// What a job's expressions read of `steps`
// ---------------------------------------------------------------------------

type Token =
  | { readonly type: 'identifier'; readonly value: string }
  | { readonly type: 'string'; readonly value: string }
  | { readonly type: 'other'; readonly value: string }
  | { readonly type: 'dot' | 'open-bracket' | 'close-bracket' };

/**
 * `expression` as the executor's tokenizer reads it, or null where that
 * tokenizer would throw (an unterminated string, a character it doesn't
 * know). Only the token kinds a `steps` read needs are kept apart.
 */
function tokenize(expression: string): Token[] | null {
  const tokens: Token[] = [];
  let index = 0;
  while (index < expression.length) {
    const char = expression[index] ?? '';
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    const pair = expression.slice(index, index + 2);
    if (['&&', '||', '==', '!=', '<=', '>='].includes(pair)) {
      tokens.push({ type: 'other', value: pair });
      index += 2;
      continue;
    }
    if ('!<>(),'.includes(char)) {
      tokens.push({ type: 'other', value: char });
      index += 1;
      continue;
    }
    if (char === '.') {
      tokens.push({ type: 'dot' });
      index += 1;
      continue;
    }
    if (char === '[' || char === ']') {
      tokens.push({ type: char === '[' ? 'open-bracket' : 'close-bracket' });
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      let value = '';
      index += 1;
      while (index < expression.length && expression[index] !== char) {
        if (expression[index] === '\\' && index + 1 < expression.length) {
          value += expression[index + 1];
          index += 2;
          continue;
        }
        value += expression[index];
        index += 1;
      }
      if (index >= expression.length) return null;
      tokens.push({ type: 'string', value });
      index += 1;
      continue;
    }
    NUMBER_AT.lastIndex = index;
    const number = NUMBER_AT.exec(expression);
    if (number) {
      tokens.push({ type: 'other', value: number[0] });
      index += number[0].length;
      continue;
    }
    IDENTIFIER_AT.lastIndex = index;
    const identifier = IDENTIFIER_AT.exec(expression);
    if (identifier) {
      tokens.push({ type: 'identifier', value: identifier[0] });
      index += identifier[0].length;
      continue;
    }
    return null;
  }
  return tokens;
}

/**
 * What some text reads of `steps`: named steps, or any step (computed). A
 * status function (`success()`, `failure()`, `cancelled()`) reads whether
 * any step before the reader failed.
 */
interface StepReads {
  readonly ids: Set<string>;
  computed: boolean;
  outcomes: boolean;
}

const STATUS_FUNCTIONS: ReadonlySet<string> = new Set([
  'success',
  'failure',
  'cancelled',
]);

/** Adds what one expression reads of `steps` to `reads`. */
function addExpressionReads(expression: string, reads: StepReads): void {
  const tokens = tokenize(expression);
  if (tokens === null) {
    // The executor can't read it either, but it may still be read some other
    // way at run time; count it as reading any step.
    if (/(?<![A-Za-z0-9_])steps(?![A-Za-z0-9_])/.test(expression))
      reads.computed = true;
    if (
      /(?<![A-Za-z0-9_])(?:success|failure|cancelled)(?![A-Za-z0-9_])/.test(
        expression,
      )
    )
      reads.outcomes = true;
    return;
  }
  tokens.forEach((token, index) => {
    if (token.type !== 'identifier') return;
    // After a dot it is a property name, not a context or function.
    if (tokens[index - 1]?.type === 'dot') return;
    if (STATUS_FUNCTIONS.has(token.value)) {
      reads.outcomes = true;
      return;
    }
    if (token.value !== 'steps') return;
    const next = tokens[index + 1];
    const name = tokens[index + 2];
    if (next?.type === 'dot' && name?.type === 'identifier') {
      reads.ids.add(name.value);
      return;
    }
    if (
      next?.type === 'open-bracket' &&
      name?.type === 'string' &&
      tokens[index + 3]?.type === 'close-bracket'
    ) {
      reads.ids.add(name.value);
      return;
    }
    // `steps[name]`, `toJSON(steps)` and the like: any step.
    reads.computed = true;
  });
}

/**
 * Adds what a templated value reads: the text inside each `${{ }}`, found
 * as the executor finds it (on one line, so a multiline one in literal text
 * such as a heredoc stays text) in one pass.
 */
const MAX_TEMPLATE_SCAN_NODES = 10_000;

function addTemplateReads(value: unknown, reads: StepReads): void {
  const stack: unknown[] = [value];
  let visited = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    visited += 1;
    if (visited > MAX_TEMPLATE_SCAN_NODES) {
      reads.computed = true;
      return;
    }
    if (typeof item === 'string') {
      for (const expression of templateExpressions(item))
        addExpressionReads(expression, reads);
      continue;
    }
    if (Array.isArray(item)) {
      for (let index = item.length - 1; index >= 0; index -= 1)
        stack.push(item[index]);
      continue;
    }
    if (typeof item === 'object' && item !== null) {
      const values = Object.values(item);
      for (let index = values.length - 1; index >= 0; index -= 1)
        stack.push(values[index]);
    }
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What a step reads: its `if` as a whole expression, and every template. */
function stepReads(step: Step): StepReads {
  const reads: StepReads = { ids: new Set(), computed: false, outcomes: false };
  const literal = literalWithKeys(step);
  for (const [key, field] of Object.entries(step)) {
    const value: unknown = field;
    if (key === 'if' && typeof value === 'string') {
      const wrapped = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(value);
      addExpressionReads(wrapped?.[1] ?? value, reads);
    } else if (key === 'with' && isRecord(value)) {
      for (const [input, inputValue] of Object.entries(value))
        if (!literal.has(input)) addTemplateReads(inputValue, reads);
    } else {
      addTemplateReads(value, reads);
    }
  }
  return reads;
}

function outputReads(value: unknown): StepReads {
  const reads: StepReads = { ids: new Set(), computed: false, outcomes: false };
  addTemplateReads(value, reads);
  return reads;
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/** A step's ID as the executor assigns it, generated ones included. */
function assignedIds(job: Job, jobId: string): readonly string[] | null {
  try {
    return assignStepIds(job.steps, jobId).map((step) => step.id);
  } catch {
    return null;
  }
}

/**
 * Where a step of the edited job came from: for each position after the
 * edit, the position it held before, or -1 for a new step. Steps are tracked
 * by position, not by object, because YAML aliases can put one step object
 * at several positions.
 */
type Origins = readonly number[];

/**
 * What a reader at `reader` sees of the step at `at`: its position before
 * (-1 for a new step), and whether it has run. The executor enters every
 * step of the job as pending before the first one runs, so a reader sees
 * the steps at and after it too, as pending.
 */
function seen(at: number, reader: number, origins: Origins | null): string {
  const origin = origins === null ? at : (origins[at] ?? -1);
  return `${String(origin)}${at < reader ? '' : ' pending'}`;
}

/** What `id` names for a reader at `reader`, or `missing`. */
function resolve(
  id: string,
  reader: number,
  ids: readonly string[],
  origins: Origins | null,
): string {
  const at = ids.indexOf(id);
  return at < 0 ? 'missing' : seen(at, reader, origins);
}

/** Every step a whole-context read sees, in run order. */
function visible(
  reader: number,
  ids: readonly string[],
  origins: Origins | null,
): string {
  return ids.map((id, at) => `${id}@${seen(at, reader, origins)}`).join(',');
}

function readerOf(step: Step, stepIndex: number): WorkflowDesignerReader {
  const name: unknown = step.name;
  return {
    kind: 'step',
    stepIndex,
    ...(typeof name === 'string' ? { name } : {}),
    ...(typeof step.id === 'string' && step.id !== '' ? { id: step.id } : {}),
  };
}

/** The step IDs a pipeline's dependency manifest scopes entries to. */
export function dependencyStepIds(
  pipeline: Pipeline,
): readonly { readonly dependency: string; readonly stepId: string }[] {
  const found: { dependency: string; stepId: string }[] = [];
  // A draft can hold a manifest that isn't a list; it names no steps.
  const entries: unknown = pipeline.dependencies;
  if (!Array.isArray(entries)) return found;
  for (const entry of entries) {
    // A draft can hold entries that aren't mappings; they scope no steps.
    if (!isRecord(entry)) continue;
    const steps: unknown = entry.steps;
    if (!Array.isArray(steps)) continue;
    const dependency: unknown = entry.id;
    for (const raw of steps) {
      // Normalization trims these IDs before it resolves them.
      const stepId = typeof raw === 'string' ? raw.trim() : '';
      if (stepId !== '')
        found.push({
          dependency: typeof dependency === 'string' ? dependency : stepId,
          stepId,
        });
    }
  }
  return found;
}

/**
 * The first reader whose reads the edit changes, or null when every read
 * resolves to the same step, seen at the same point in the run.
 */
function changedReader(
  pipeline: Pipeline,
  jobId: string,
  before: Job,
  after: Job,
  origins: Origins,
): WorkflowDesignerRefusal | 'invalid' | null {
  const beforeIds = assignedIds(before, jobId);
  const afterIds = assignedIds(after, jobId);
  if (beforeIds === null || afterIds === null) return 'invalid';
  const readers: {
    readonly reads: StepReads;
    readonly before: number;
    readonly after: number;
    readonly reader: WorkflowDesignerReader;
  }[] = [];
  before.steps.forEach((step, index) => {
    const afterIndex = origins.indexOf(index);
    // A removed step reads nothing any more.
    if (afterIndex < 0) return;
    readers.push({
      reads: stepReads(after.steps[afterIndex] ?? step),
      before: index,
      after: afterIndex,
      // Named where it is now: the edit is refused, so nothing moves.
      reader: readerOf(step, index),
    });
  });
  // Job outputs read once every step has run.
  for (const [key, value] of Object.entries(before.outputs ?? {}))
    readers.push({
      reads: outputReads(value),
      before: Number.POSITIVE_INFINITY,
      after: Number.POSITIVE_INFINITY,
      reader: { kind: 'output', key },
    });
  // The steps something reads, by position before, with who reads them.
  const readSteps = new Map<number, WorkflowDesignerReader>();
  // The steps whose conditions read earlier steps' outcomes.
  const observers = new Map<number, WorkflowDesignerReader>();
  for (const { reads, before: b, after: a, reader } of readers) {
    for (const id of reads.ids) {
      if (resolve(id, b, beforeIds, null) !== resolve(id, a, afterIds, origins))
        return { kind: 'reads', reader };
      // Only a step that has run can have a value that depends on order.
      const producer = beforeIds.indexOf(id);
      if (producer >= 0 && producer < b && !readSteps.has(producer))
        readSteps.set(producer, reader);
    }
    // A whole-context read sees which steps ran, and in what order.
    if (reads.computed) {
      if (visible(b, beforeIds, null) !== visible(a, afterIds, origins))
        return { kind: 'reads', reader };
      for (let at = 0; at < Math.min(b, beforeIds.length); at += 1)
        if (!readSteps.has(at)) readSteps.set(at, reader);
    }
    // A status function sees whether any step before the reader failed.
    if (reads.outcomes && Number.isFinite(b)) observers.set(b, reader);
  }
  // A dependency scoped to steps names them by ID across the workflow.
  for (const { dependency, stepId } of dependencyStepIds(pipeline)) {
    const was = beforeIds.flatMap((id, at) => (id === stepId ? [at] : []));
    const now = afterIds.flatMap((id, at) =>
      id === stepId ? [origins[at] ?? -1] : [],
    );
    if (was.join(',') !== now.join(','))
      return { kind: 'reads', reader: { kind: 'dependency', id: dependency } };
  }
  // A step skips once an earlier one fails, so a read step must keep the
  // steps that run before it, in their order: otherwise a failure or a
  // changed environment could leave it unrun where it ran, or run where it
  // didn't. New and removed steps are the edit
  // itself: a step the user adds or removes may fail or not, and refusing
  // every insert before a read step would block most inserts.
  const kept = new Set(origins.filter((origin) => origin >= 0));
  const keepsPredecessors = (step: number): boolean => {
    const at = origins.indexOf(step);
    if (at < 0) return true;
    const was = positions(step).filter((origin) => kept.has(origin));
    // In run order: each step can write the dynamic environment that later
    // conditions read, and which steps write it can't be told statically.
    const now = origins.slice(0, at).filter((origin) => origin >= 0);
    return was.join(',') === now.join(',');
  };
  for (const [producer, reader] of readSteps)
    if (!keepsPredecessors(producer)) return { kind: 'order', reader };
  for (const [step, reader] of observers)
    if (!keepsPredecessors(step)) return { kind: 'outcomes', reader };
  return null;
}

/** Whether the designer shows `jobId` as cards it may edit. */
export function isEditableJob(pipeline: Pipeline, jobId: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(pipeline.jobs, jobId)) return false;
  const keys = workflowStackEditableKeys(projectWorkflowStack(pipeline));
  for (const key of keys)
    if (key === `job:${jobId}` || key.startsWith(`step:${jobId}:`)) return true;
  return false;
}

/**
 * Applies `steps` to `jobId` if every read still resolves the same way.
 * `origins` gives each new position's old position (-1 for a new step).
 */
function withSteps(
  pipeline: Pipeline,
  jobId: string,
  steps: Step[],
  origins: Origins,
  stepIndex?: number,
): WorkflowDesignerEditResult {
  const job = pipeline.jobs[jobId];
  if (!job) return { ok: false, refusal: { kind: 'not-editable' } };
  const edited: Job = { ...job, steps };
  const changed = changedReader(pipeline, jobId, job, edited, origins);
  if (changed === 'invalid')
    return { ok: false, refusal: { kind: 'not-editable' } };
  if (changed !== null) return { ok: false, refusal: changed };
  return {
    ok: true,
    pipeline: { ...pipeline, jobs: { ...pipeline.jobs, [jobId]: edited } },
    ...(stepIndex !== undefined ? { stepIndex } : {}),
  };
}

function stepsOf(pipeline: Pipeline, jobId: string): Step[] | null {
  if (!isEditableJob(pipeline, jobId)) return null;
  const job = pipeline.jobs[jobId];
  return job && Array.isArray(job.steps) ? [...job.steps] : null;
}

/** Positions 0 to `count - 1`, to splice alongside a job's steps. */
function positions(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index);
}

// ---------------------------------------------------------------------------
// The edits
// ---------------------------------------------------------------------------

/**
 * An ID for a new step in `jobId`, from `base`: not taken by any step and not
 * read anywhere in the job, so adding it changes no read.
 */
export function newWorkflowStepId(
  pipeline: Pipeline,
  jobId: string,
  base: string,
): string {
  const job = pipeline.jobs[jobId];
  const taken = new Set<string>(job ? (assignedIds(job, jobId) ?? []) : []);
  for (const step of job?.steps ?? [])
    for (const id of stepReads(step).ids) taken.add(id);
  for (const value of Object.values(job?.outputs ?? {}))
    for (const id of outputReads(value).ids) taken.add(id);
  for (const { stepId } of dependencyStepIds(pipeline)) taken.add(stepId);
  const cleaned = base.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  const stem = IDENTIFIER.test(cleaned) ? cleaned : 'step';
  if (!taken.has(stem)) return stem;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${stem}_${String(suffix)}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Inserts `step` into `jobId` at `index` (0 to the job's step count). */
export function insertWorkflowStep(
  pipeline: Pipeline,
  jobId: string,
  index: number,
  step: Step,
): WorkflowDesignerEditResult {
  const steps = stepsOf(pipeline, jobId);
  if (
    steps === null ||
    !Number.isInteger(index) ||
    index < 0 ||
    index > steps.length
  )
    return { ok: false, refusal: { kind: 'not-editable' } };
  const origins = positions(steps.length);
  steps.splice(index, 0, step);
  origins.splice(index, 0, -1);
  return withSteps(pipeline, jobId, steps, origins, index);
}

/** Removes the step at `index` from `jobId`. */
export function removeWorkflowStep(
  pipeline: Pipeline,
  jobId: string,
  index: number,
): WorkflowDesignerEditResult {
  const steps = stepsOf(pipeline, jobId);
  if (steps === null || !Number.isInteger(index) || steps[index] === undefined)
    return { ok: false, refusal: { kind: 'not-editable' } };
  const origins = positions(steps.length);
  steps.splice(index, 1);
  origins.splice(index, 1);
  return withSteps(pipeline, jobId, steps, origins);
}

/** Moves the step at `from` to `to` within `jobId`. */
export function moveWorkflowStep(
  pipeline: Pipeline,
  jobId: string,
  from: number,
  to: number,
): WorkflowDesignerEditResult {
  const steps = stepsOf(pipeline, jobId);
  if (
    steps === null ||
    !Number.isInteger(from) ||
    steps[from] === undefined ||
    !Number.isInteger(to) ||
    to < 0 ||
    to >= steps.length
  )
    return { ok: false, refusal: { kind: 'not-editable' } };
  const origins = positions(steps.length);
  const [moved] = steps.splice(from, 1);
  const [movedOrigin] = origins.splice(from, 1);
  if (moved === undefined || movedOrigin === undefined)
    return { ok: false, refusal: { kind: 'not-editable' } };
  steps.splice(to, 0, moved);
  origins.splice(to, 0, movedOrigin);
  return withSteps(pipeline, jobId, steps, origins, to);
}

/**
 * Sets, or with `undefined` clears, the ID of the step at `index`. Refused
 * when anything reads the step by its current ID, or would start reading it
 * by the new one: the designer doesn't rewrite those reads.
 */
export function setWorkflowStepId(
  pipeline: Pipeline,
  jobId: string,
  index: number,
  id: string | undefined,
): WorkflowDesignerEditResult {
  const steps = stepsOf(pipeline, jobId);
  const step = Number.isInteger(index) ? steps?.[index] : undefined;
  if (steps === null || step === undefined)
    return { ok: false, refusal: { kind: 'not-editable' } };
  if (id !== undefined && !IDENTIFIER.test(id))
    return { ok: false, refusal: { kind: 'invalid-id' } };
  if (
    id !== undefined &&
    steps.some((other, otherIndex) => otherIndex !== index && other.id === id)
  )
    return { ok: false, refusal: { kind: 'duplicate-id' } };
  const renamed: Step = { ...step };
  if (id === undefined) delete renamed.id;
  else renamed.id = id;
  steps[index] = renamed;
  return withSteps(pipeline, jobId, steps, positions(steps.length), index);
}

// ---------------------------------------------------------------------------
// A step's condition (CAN-7836 phase 02)
// ---------------------------------------------------------------------------

/** The text inside a condition, without a whole-value `${{ }}`. */
function conditionBody(condition: string): string {
  const trimmed = condition.trim();
  return trimmed.startsWith('${{') &&
    trimmed.endsWith('}}') &&
    trimmed.length >= 5
    ? trimmed.slice(3, -2)
    : condition;
}

const HASH_BASE_1 = 1315423911;
const HASH_BASE_2 = 2654435761;
const MAX_COMPUTED_SCAN_TOKENS = 100_000;
const MAX_COMPUTED_COMPARE_BUDGET = 100_000;

interface TokenHashes {
  readonly prefix1: Uint32Array;
  readonly prefix2: Uint32Array;
  readonly pow1: Uint32Array;
  readonly pow2: Uint32Array;
}

interface ComputedRefScan {
  readonly tokens: readonly Token[];
  readonly whole: boolean;
  readonly props: ReadonlySet<string>;
  readonly brackets: readonly {
    readonly start: number;
    readonly end: number;
  }[];
}

function hashToken(token: Token, seed: number): number {
  let hash = seed >>> 0;
  const mix = (code: number): void => {
    hash ^= code;
    hash = Math.imul(hash, 16777619) >>> 0;
  };
  const tag =
    token.type === 'identifier'
      ? 1
      : token.type === 'string'
        ? 2
        : token.type === 'other'
          ? 3
          : token.type === 'dot'
            ? 4
            : token.type === 'open-bracket'
              ? 5
              : 6;
  mix(tag);
  if ('value' in token) {
    mix(token.value.length);
    for (let i = 0; i < token.value.length; i += 1)
      mix(token.value.charCodeAt(i));
  }
  return hash;
}

function buildTokenHashes(tokens: readonly Token[]): TokenHashes {
  const n = tokens.length;
  const prefix1 = new Uint32Array(n + 1);
  const prefix2 = new Uint32Array(n + 1);
  const pow1 = new Uint32Array(n + 1);
  const pow2 = new Uint32Array(n + 1);
  pow1[0] = 1;
  pow2[0] = 1;
  for (let i = 0; i < n; i += 1) {
    const token = tokens[i];
    const h1 = token ? hashToken(token, 2166136261) : 0;
    const h2 = token ? hashToken(token, 374761393) : 0;
    prefix1[i + 1] = (Math.imul(prefix1[i] ?? 0, HASH_BASE_1) + h1) >>> 0;
    prefix2[i + 1] = (Math.imul(prefix2[i] ?? 0, HASH_BASE_2) + h2) >>> 0;
    pow1[i + 1] = Math.imul(pow1[i] ?? 1, HASH_BASE_1) >>> 0;
    pow2[i + 1] = Math.imul(pow2[i] ?? 1, HASH_BASE_2) >>> 0;
  }
  return { prefix1, prefix2, pow1, pow2 };
}

function spanHashKey(hashes: TokenHashes, start: number, end: number): string {
  const len = end - start;
  const h1 =
    ((hashes.prefix1[end] ?? 0) -
      Math.imul(hashes.prefix1[start] ?? 0, hashes.pow1[len] ?? 1)) >>>
    0;
  const h2 =
    ((hashes.prefix2[end] ?? 0) -
      Math.imul(hashes.prefix2[start] ?? 0, hashes.pow2[len] ?? 1)) >>>
    0;
  return `${String(len)}:${String(h1)}:${String(h2)}`;
}

function tokenEqual(a: Token | undefined, b: Token | undefined): boolean {
  if (a === undefined || b === undefined || a.type !== b.type) return false;
  if ('value' in a && 'value' in b) return a.value === b.value;
  return true;
}

/**
 * Linear-time scan of computed references to `root` (`steps` or `needs`)
 * in `expression`, excluding static `.id` and `['id']` lookups. Bracket spans
 * are recorded by token index so nested selectors never allocate quadratic
 * strings. Returns `'unparsed'` when `expression` mentions `root` but cannot
 * be tokenized, exceeds the token scan bound, or has an unclosed bracket.
 */
function scanComputedRefs(
  expression: string,
  root: 'steps' | 'needs',
): ComputedRefScan | 'unparsed' {
  const tokens = tokenize(expression);
  if (tokens === null) {
    const pattern =
      root === 'steps'
        ? /(?<![A-Za-z0-9_])steps(?![A-Za-z0-9_])/
        : /(?<![A-Za-z0-9_])needs(?![A-Za-z0-9_])/;
    return pattern.test(expression)
      ? 'unparsed'
      : { tokens: [], whole: false, props: new Set(), brackets: [] };
  }
  if (tokens.length > MAX_COMPUTED_SCAN_TOKENS) return 'unparsed';
  const matchingBracket = new Int32Array(tokens.length).fill(-1);
  const bracketStack: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token?.type === 'open-bracket') bracketStack.push(i);
    else if (token?.type === 'close-bracket') {
      const open = bracketStack.pop();
      if (open !== undefined) matchingBracket[open] = i;
    }
  }
  let whole = false;
  const props = new Set<string>();
  const brackets: { readonly start: number; readonly end: number }[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.type !== 'identifier' || token.value !== root) continue;
    if (tokens[index - 1]?.type === 'dot') continue;
    const directNext = tokens[index + 1];
    const directName = tokens[index + 2];
    if (directNext?.type === 'dot' && directName?.type === 'identifier')
      continue;
    if (
      directNext?.type === 'open-bracket' &&
      directName?.type === 'string' &&
      tokens[index + 3]?.type === 'close-bracket'
    )
      continue;
    // Unwrap redundant parentheses around `steps`/`needs` so `(steps).foo` or
    // `(steps)['foo']` keep distinct targets rather than colliding as `whole`.
    let start = index;
    let end = index;
    for (;;) {
      const prev = tokens[start - 1];
      const after = tokens[end + 1];
      if (
        prev?.type === 'other' &&
        prev.value === '(' &&
        after?.type === 'other' &&
        after.value === ')'
      ) {
        start -= 1;
        end += 1;
        continue;
      }
      break;
    }
    const next = tokens[end + 1];
    if (next?.type === 'dot') {
      const target = tokens[end + 2];
      if (target?.type === 'identifier') {
        props.add(target.value);
        continue;
      }
    }
    if (next?.type === 'open-bracket') {
      const close = matchingBracket[end + 1] ?? -1;
      if (close < 0) return 'unparsed';
      brackets.push({ start: end + 2, end: close });
      continue;
    }
    whole = true;
  }
  return { tokens, whole, props, brackets };
}

function addsComputedRef(
  before: string,
  after: string,
  root: 'steps' | 'needs',
): boolean {
  const afterScan = scanComputedRefs(after, root);
  if (afterScan === 'unparsed') return true;
  if (
    !afterScan.whole &&
    afterScan.props.size === 0 &&
    afterScan.brackets.length === 0
  )
    return false;
  const beforeScan = scanComputedRefs(before, root);
  if (beforeScan === 'unparsed') return true;
  if (afterScan.whole && !beforeScan.whole) return true;
  for (const prop of afterScan.props)
    if (!beforeScan.props.has(prop)) return true;
  if (afterScan.brackets.length === 0) return false;
  if (beforeScan.brackets.length === 0) return true;
  const beforeHashes = buildTokenHashes(beforeScan.tokens);
  const beforeByHash = new Map<string, number[]>();
  for (const span of beforeScan.brackets) {
    const key = spanHashKey(beforeHashes, span.start, span.end);
    const list = beforeByHash.get(key);
    if (list) list.push(span.start);
    else beforeByHash.set(key, [span.start]);
  }
  const afterHashes = buildTokenHashes(afterScan.tokens);
  let compareBudget = MAX_COMPUTED_COMPARE_BUDGET;
  for (const span of afterScan.brackets) {
    const key = spanHashKey(afterHashes, span.start, span.end);
    const candidates = beforeByHash.get(key);
    if (!candidates) return true;
    const len = span.end - span.start;
    let matched = false;
    for (const bStart of candidates) {
      if (compareBudget < len) return true;
      compareBudget -= len;
      let equal = true;
      for (let offset = 0; offset < len; offset += 1) {
        if (
          !tokenEqual(
            beforeScan.tokens[bStart + offset],
            afterScan.tokens[span.start + offset],
          )
        ) {
          equal = false;
          break;
        }
      }
      if (equal) {
        matched = true;
        break;
      }
    }
    if (!matched) return true;
  }
  return false;
}

/** Named jobs that a condition reads statically from `needs`. */
function needsReads(expression: string): ReadonlySet<string> {
  const jobs = new Set<string>();
  const tokens = tokenize(expression);
  if (tokens === null) return jobs;
  tokens.forEach((token, index) => {
    if (token.type !== 'identifier' || token.value !== 'needs') return;
    if (tokens[index - 1]?.type === 'dot') return;
    const next = tokens[index + 1];
    const name = tokens[index + 2];
    if (next?.type === 'dot' && name?.type === 'identifier') {
      jobs.add(name.value);
      return;
    }
    if (
      next?.type === 'open-bracket' &&
      name?.type === 'string' &&
      tokens[index + 3]?.type === 'close-bracket'
    )
      jobs.add(name.value);
  });
  return jobs;
}

function sameEntries(
  a: readonly WorkflowManualEntry[] | null,
  b: readonly WorkflowManualEntry[] | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((entry) => b.includes(entry));
}

/**
 * Sets, or with `undefined` clears, the condition of the step at `index`.
 * Applied only when every reference it adds resolves at the step (a step
 * that runs before it in its job, a job it waits for), when its entry
 * filter names entries the workflow starts from and never widens the step to
 * an entry whose event data it can't read, and when every other read in the
 * job still resolves the same way. Otherwise refused with `pipeline`
 * unchanged.
 */
export function setWorkflowStepCondition(
  pipeline: Pipeline,
  jobId: string,
  index: number,
  condition: string | undefined,
  { expressionRoots }: { readonly expressionRoots: readonly string[] },
): WorkflowDesignerEditResult {
  const steps = stepsOf(pipeline, jobId);
  const step = Number.isInteger(index) ? steps?.[index] : undefined;
  const job = pipeline.jobs[jobId];
  if (steps === null || step === undefined || job === undefined)
    return { ok: false, refusal: { kind: 'not-editable' } };
  const was: unknown = step.if;
  const before = readStepCondition(was);
  if (
    (condition ?? '') === before &&
    (condition !== undefined || was === undefined)
  )
    return { ok: true, pipeline, stepIndex: index };
  const after = condition ?? '';
  if (condition !== undefined && !parsesAsCondition(after))
    return { ok: false, refusal: { kind: 'unparsed' } };

  // References the new condition adds must resolve where the step runs.
  const oldReads: StepReads = {
    ids: new Set(),
    computed: false,
    outcomes: false,
  };
  const newReads: StepReads = {
    ids: new Set(),
    computed: false,
    outcomes: false,
  };
  const beforeBody = conditionBody(before);
  const afterBody = conditionBody(after);
  addExpressionReads(beforeBody, oldReads);
  addExpressionReads(afterBody, newReads);
  const ids = assignedIds(job, jobId);
  if (ids === null) return { ok: false, refusal: { kind: 'not-editable' } };
  for (const id of newReads.ids) {
    if (oldReads.ids.has(id)) continue;
    const at = ids.indexOf(id);
    if (at < 0) return { ok: false, refusal: { kind: 'reads-missing', id } };
    if (at >= index) return { ok: false, refusal: { kind: 'reads-later', id } };
  }
  if (
    addsComputedRef(beforeBody, afterBody, 'steps') ||
    addsComputedRef(beforeBody, afterBody, 'needs')
  )
    return { ok: false, refusal: { kind: 'computed-read' } };
  const oldNeeds = needsReads(beforeBody);
  const newNeeds = needsReads(afterBody);
  const needs = normalizeNeeds(job.needs);
  for (const needed of newNeeds)
    if (!oldNeeds.has(needed) && !needs.includes(needed))
      return { ok: false, refusal: { kind: 'reads-other-job', jobId: needed } };

  const edited: Step = { ...step };
  if (condition === undefined) delete edited.if;
  else edited.if = condition;

  // The entries it runs from. Settings checks only the forms it writes: an
  // entry filter and a rest that reads nothing of the run context. A
  // condition that reads the run context any other way, before or after,
  // isn't decided here; it's refused, and edited in YAML (CAN-7836).
  const roots = expressionRoots;
  if (
    isSettingsConditionLocked(was, roots) ||
    isSettingsConditionLocked(condition, roots)
  )
    return { ok: false, refusal: { kind: 'context' } };
  const oldShape = conditionShape(was, roots);
  const newShape = conditionShape(condition, roots);
  const oldEntries = oldShape.kind === 'filter' ? oldShape.entries : null;
  const newEntries = newShape.kind === 'filter' ? newShape.entries : null;
  // Any gating condition besides an entry filter may keep a step from running,
  // so removing or changing it must not assume prior reach on missing data.
  const oldGuard = conditionGuard(was, roots);
  const newGuard = conditionGuard(condition, roots);
  const guardChanged = oldGuard !== null && oldGuard !== newGuard;
  const trigger =
    newEntries !== null || !sameEntries(oldEntries, newEntries) || guardChanged
      ? projectWorkflowTrigger(pipeline, expressionRoots)
      : null;
  if (newEntries !== null && trigger?.fromWorkflow)
    return { ok: false, refusal: { kind: 'entry-from-workflow' } };
  if (
    trigger !== null &&
    (!sameEntries(oldEntries, newEntries) || guardChanged)
  ) {
    const on = trigger.entries;
    if (newEntries !== null) {
      // An entry it already ran from stays, even one turned off since...
      for (const entry of newEntries)
        if (!on.includes(entry) && !oldEntries?.includes(entry))
          return { ok: false, refusal: { kind: 'entry-off', entry } };
      // ...but at least one must still be on, or the step never runs.
      const off = newEntries.find((entry) => !on.includes(entry));
      if (off !== undefined && !newEntries.some((entry) => on.includes(entry)))
        return { ok: false, refusal: { kind: 'entry-off', entry: off } };
    }
    // A step runs only where its job does too. A job condition that reads
    // the run context some other way can't be checked against.
    // `needs` is followed too: a job with no `if:` runs only where every job
    // it needs succeeded (CAN-7836).
    const jobShape = conditionShape(job.if, roots);
    const reach = workflowJobReach(pipeline, roots);
    if (jobShape.kind === 'context' || reach.unknown.has(jobId))
      return { ok: false, refusal: { kind: 'context' } };
    const jobSure = (
      job.max_iterations === 0
        ? []
        : (reach.sure.get(jobId) ?? WORKFLOW_MANUAL_ENTRIES)
    ).filter((entry) => on.includes(entry));
    const jobFrom =
      job.max_iterations === 0
        ? []
        : (reach.maybe.get(jobId) ?? on).filter((entry) => on.includes(entry));
    if (
      newEntries !== null &&
      !newEntries.some((entry) => jobSure.includes(entry))
    ) {
      const name: unknown = job.name;
      return {
        ok: false,
        refusal: {
          kind: 'entry-job',
          jobId,
          ...(typeof name === 'string' ? { name } : {}),
          entries: jobSure,
        },
      };
    }
    // Every entry the step can now run from, where it couldn't before, must
    // supply the event data its templates read. Data it reads some other
    // way may need any entry's, so it can't run from a new one.
    const data = templateContextUse(edited, roots, job.env);
    const wasFrom = guardChanged
      ? []
      : (oldEntries ?? on).filter((entry) => jobFrom.includes(entry));
    const newNever = conditionNeverRuns(condition, roots);
    const nowFrom = (newNever ? [] : (newEntries ?? on)).filter(
      (entry) => jobFrom.includes(entry) && on.includes(entry),
    );
    const addedEntries = nowFrom.filter((entry) => !wasFrom.includes(entry));
    if (
      addedEntries.length > 0 &&
      (data.unknown || data.eventName || data.data.size > 0)
    ) {
      // A run carries only its own entry's event data. Where the step already
      // runs unconditionally from an entry without some data, it already meets
      // that data missing, and another such entry changes nothing it reads.
      const prevBlocks = (entry: WorkflowManualEntry): boolean => {
        for (let prevIndex = 0; prevIndex < index; prevIndex += 1)
          if (stepCanStopOnEntry(steps[prevIndex], entry, roots)) return true;
        return false;
      };
      const wasRuns =
        oldGuard !== null || reach.guarded.has(jobId) || data.data.size === 0
          ? []
          : (oldEntries ?? on).filter(
              (entry) =>
                jobSure.includes(entry) &&
                on.includes(entry) &&
                !prevBlocks(entry),
            );
      for (const entry of addedEntries) {
        if (data.unknown || data.eventName)
          return { ok: false, refusal: { kind: 'context' } };
        const reads = firstUncoveredPayloadRead(
          data.data,
          entry,
          wasRuns,
          (other) =>
            prevBlocks(entry) ||
            entryInputsDiffer(pipeline, other, entry) ||
            gatedAncestorCanStopOnEntry(pipeline, jobId, other, entry, roots),
        );
        if (reads !== undefined)
          return {
            ok: false,
            refusal: { kind: 'entry-data', entry, reads },
          };
      }
    }
    // A run another workflow started carries whatever its parent had, so a
    // step that reads event data can't lose a filter or guard there.
    const [reads] = data.data;
    if (
      trigger.fromWorkflow &&
      !newNever &&
      (oldEntries !== null || guardChanged)
    ) {
      if (data.unknown) return { ok: false, refusal: { kind: 'context' } };
      if (reads !== undefined)
        return { ok: false, refusal: { kind: 'entry-data-workflow', reads } };
    }
  }

  steps[index] = edited;
  return withSteps(pipeline, jobId, steps, positions(steps.length), index);
}
