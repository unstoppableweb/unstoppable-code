import {
  normalizeNeeds,
  type Job,
  type Pipeline,
  type PipelineScalar,
  type Step,
} from './document';
import { parseRouterRoutes } from './router-step';

export const SPLIT_ROUTER_USES = 'builtin/router';

export const MAX_PATH_LABEL_LENGTH = 60;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

const LITERAL_WORDS: ReadonlySet<string> = new Set(['true', 'false', 'null']);

export function isExpressionIdentifier(value: string): boolean {
  return IDENTIFIER.test(value) && !LITERAL_WORDS.has(value);
}

export function routeOutputTemplate(routerId: string): string {
  return `\${{ steps.${routerId}.outputs.route }}`;
}

export function routeGuard(jobId: string, key: string, label: string): string {
  return `success() && needs.${jobId}.outputs.${key} == '${label}'`;
}

export function routesInput(labels: readonly string[]): string {
  return JSON.stringify(labels);
}

const ROUTE_OUTPUT =
  /^\$\{\{ steps\.([A-Za-z_][A-Za-z0-9_]*)\.outputs\.route \}\}$/;
const GUARD =
  /^success\(\) && needs\.([A-Za-z_][A-Za-z0-9_]*)\.outputs\.([A-Za-z_][A-Za-z0-9_]*) == '([^'\\]*)'$/;

export type WorkflowPathLabelProblem =
  | 'empty'
  | 'too-long'
  | 'characters'
  | 'duplicate';

function labelTextProblem(label: string): WorkflowPathLabelProblem | null {
  if (label.trim() === '') return 'empty';
  if (label.length > MAX_PATH_LABEL_LENGTH) return 'too-long';
  const control = [...label].some((char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
  if (
    label !== label.trim() ||
    control ||
    /['"\\]/.test(label) ||
    label.includes('${{') ||
    /\s{2}|[^\S ]/.test(label)
  )
    return 'characters';
  return null;
}

export function workflowPathLabelProblem(
  label: string,
  others: readonly string[],
): WorkflowPathLabelProblem | null {
  const problem = labelTextProblem(label);
  if (problem !== null) return problem;
  const folded = label.toLowerCase();
  if (others.some((other) => other.toLowerCase() === folded))
    return 'duplicate';
  return null;
}

export interface WorkflowSplitPath {
  readonly label: string;
  readonly jobId: string;
}

export interface WorkflowSplit {
  readonly jobId: string;
  readonly routerStepIndex: number;
  readonly routerId: string;
  readonly outputKey: string;
  readonly paths: readonly WorkflowSplitPath[];
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function dependentsByJob(pipeline: Pipeline): ReadonlyMap<string, string[]> {
  const dependents = new Map<string, string[]>();
  for (const [id, job] of Object.entries(pipeline.jobs))
    for (const need of new Set(normalizeNeeds(job.needs))) {
      const list = dependents.get(need) ?? [];
      list.push(id);
      dependents.set(need, list);
    }
  return dependents;
}

function routerLabels(step: Step, count: number): readonly string[] | null {
  const input: unknown = step.with;
  if (!isRecord(input)) return null;
  const raw = input.routes;
  if (typeof raw !== 'string') return null;
  let labels: string[];
  try {
    labels = parseRouterRoutes(raw);
  } catch {
    return null;
  }
  if (labels.length !== count || labels.length < 2) return null;
  if (routesInput(labels) !== raw) return null;
  const seen = new Set<string>();
  for (const label of labels) {
    const folded = label.toLowerCase();
    if (labelTextProblem(label) !== null || seen.has(folded)) return null;
    seen.add(folded);
  }
  return labels;
}

export function readWorkflowSplit(
  pipeline: Pipeline,
  jobId: string,
): WorkflowSplit | null {
  if (!isExpressionIdentifier(jobId) || !own(pipeline.jobs, jobId)) return null;
  const job: Job | undefined = pipeline.jobs[jobId];
  if (!job || !Array.isArray(job.steps)) return null;
  const outputs: unknown = job.outputs;
  if (!isRecord(outputs)) return null;

  const dependentsOf = dependentsByJob(pipeline);
  const dependents = dependentsOf.get(jobId) ?? [];
  let outputKey: string | null = null;
  const byLabel = new Map<string, string>();
  for (const dependent of dependents) {
    const path = pipeline.jobs[dependent];
    if (!path || path.strategy !== undefined) return null;
    const needs = [...new Set(normalizeNeeds(path.needs))];
    if (needs.length !== 1 || needs[0] !== jobId) return null;
    if ((dependentsOf.get(dependent) ?? []).length > 0) return null;
    const condition: unknown = path.if;
    const guard = typeof condition === 'string' ? GUARD.exec(condition) : null;
    if (!guard || guard[1] !== jobId) return null;
    const key = guard[2] ?? '';
    const label = guard[3] ?? '';
    if (!isExpressionIdentifier(key)) return null;
    if (outputKey !== null && outputKey !== key) return null;
    outputKey = key;
    if (byLabel.has(label)) return null;
    byLabel.set(label, dependent);
  }
  if (outputKey === null || !own(outputs, outputKey)) return null;
  const template = outputs[outputKey];
  const routerMatch =
    typeof template === 'string' ? ROUTE_OUTPUT.exec(template) : null;
  const routerId = routerMatch?.[1];
  if (routerId === undefined || !isExpressionIdentifier(routerId)) return null;

  const routerIndexes = job.steps.flatMap((step: unknown, index) =>
    isRecord(step) && step.id === routerId ? [index] : [],
  );
  const [routerStepIndex] = routerIndexes;
  if (routerIndexes.length !== 1 || routerStepIndex === undefined) return null;
  const router = job.steps[routerStepIndex];
  if (
    !router ||
    router.uses !== SPLIT_ROUTER_USES ||
    router.if !== undefined ||
    router.continue_on_error !== undefined
  )
    return null;
  const labels = routerLabels(router, byLabel.size);
  if (!labels) return null;
  const paths: WorkflowSplitPath[] = [];
  for (const label of labels) {
    const pathJob = byLabel.get(label);
    if (pathJob === undefined) return null;
    paths.push({ label, jobId: pathJob });
  }
  return { jobId, routerStepIndex, routerId, outputKey, paths };
}

export function routerLacksInput(step: Step): boolean {
  const input: unknown = step.with;
  if (!isRecord(input)) return true;
  const blank = (value: unknown): boolean =>
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '');
  return blank(input.text) && blank(input.text_file);
}

export type WorkflowRouterField =
  | 'text'
  | 'criteria'
  | 'model'
  | 'system_prompt';

export type WorkflowRouterValue =
  | { readonly kind: 'unset' }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'held'; readonly text: string };

export function readWorkflowRouterInput(
  step: Step,
  key: WorkflowRouterField,
): WorkflowRouterValue {
  const input: unknown = step.with;
  if (!isRecord(input) || !own(input, key)) return { kind: 'unset' };
  const value = input[key];
  if (value === undefined) return { kind: 'unset' };
  if (
    typeof value !== 'string' &&
    typeof value !== 'number' &&
    typeof value !== 'boolean'
  )
    return {
      kind: 'held',
      text: value === null ? '' : (JSON.stringify(value) ?? ''),
    };
  const text = String(value);
  if (key === 'model' && (text.includes('${{') || /[\r\n]/.test(text)))
    return { kind: 'held', text };
  return { kind: 'text', text };
}

export function setWorkflowRouterInput(
  step: Step,
  key: WorkflowRouterField,
  value: string | undefined,
): Step {
  const current = readWorkflowRouterInput(step, key);
  const next = value === '' && key !== 'text' ? undefined : value;
  if (
    next === undefined
      ? current.kind === 'unset'
      : current.kind === 'text' && current.text === next
  )
    return step;
  const entries: [string, PipelineScalar][] = Object.entries(
    step.with ?? {},
  ).filter(([name]) => next !== undefined || name !== key);
  if (next !== undefined) {
    const at = entries.findIndex(([name]) => name === key);
    if (at >= 0) entries[at] = [key, next];
    else entries.push([key, next]);
  }
  const result: Step = { ...step };
  if (entries.length > 0) result.with = Object.fromEntries(entries);
  else delete result.with;
  return result;
}

export function workflowRouterReadsFile(step: Step): boolean {
  const input: unknown = step.with;
  if (!isRecord(input) || !own(input, 'text_file')) return false;
  const value = input.text_file;
  return (
    (typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean') &&
    String(value).trim() !== ''
  );
}
