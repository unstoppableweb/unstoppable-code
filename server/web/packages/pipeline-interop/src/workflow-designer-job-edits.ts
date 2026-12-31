import { normalizeNeeds, type Pipeline } from './document';
import { parseRouterRoutes } from './router-step';
import {
  readWorkflowSplit,
  SPLIT_ROUTER_USES,
} from './workflow-designer-split';
import { reads } from './workflow-designer-split-edits';

export interface WorkflowJobStructure {
  readonly readNeeds: ReadonlySet<string>;
  readonly dependents: ReadonlySet<string>;
  readonly splitPath: boolean;
  readonly pathJobs: ReadonlySet<string>;
}

const NEEDS_READ =
  /(?<![A-Za-z0-9_])(?<!\.\s*)needs\s*(?:\.\s*([A-Za-z0-9_-]+)|\[\s*(['"])([^'"\\]*)\2\s*\])/g;

const WHOLE_NEEDS =
  /(?<![A-Za-z0-9_])(?<!\.\s*)needs(?!\s*\.\s*[A-Za-z_][A-Za-z0-9_-]*|\s*\[\s*(['"])[^'"\\]*\1\s*\])(?![A-Za-z0-9_])/;

function withoutLiterals(expression: string, keepNeedsKeys = true): string {
  let out = '';
  let index = 0;
  while (index < expression.length) {
    const quote = expression[index];
    if (quote !== "'" && quote !== '"') {
      out += quote;
      index += 1;
      continue;
    }
    const start = index;
    index += 1;
    while (index < expression.length && expression[index] !== quote)
      index += expression[index] === '\\' ? 2 : 1;
    index += 1;
    out +=
      keepNeedsKeys && followsNeedsBracket(out)
        ? expression.slice(start, index)
        : `${quote}${quote}`;
  }
  return out;
}

function followsNeedsBracket(text: string): boolean {
  let at = text.length - 1;
  while (at >= 0 && /\s/.test(text[at] ?? '')) at -= 1;
  if (text[at] !== '[') return false;
  at -= 1;
  while (at >= 0 && /\s/.test(text[at] ?? '')) at -= 1;
  return text.slice(at - 4, at + 1) === 'needs';
}

function needsReadBy(job: unknown): {
  readonly ids: ReadonlySet<string>;
  readonly whole: boolean;
} {
  const ids = new Set<string>();
  let whole = false;
  reads(job, (expression, condition) => {
    const text = condition ? withoutLiterals(expression) : expression;
    if (WHOLE_NEEDS.test(text)) whole = true;
    for (const match of text.matchAll(NEEDS_READ)) {
      const id = match[1] ?? match[3];
      if (id !== undefined) ids.add(id);
    }
    return whole;
  });
  return { ids, whole };
}

const ROUTE_GUARD =
  /^\s*success\(\)\s*&&\s*needs\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*outputs\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*==\s*'([^'\\]*)'\s*$/;
const ROUTE_OUTPUT =
  /^\$\{\{\s*steps\.([A-Za-z_][A-Za-z0-9_]*)\.outputs\.route\s*\}\}$/;

function isPathJob(
  pipeline: Pipeline,
  jobId: string,
  splitOf: (routerJobId: string) => ReturnType<typeof readWorkflowSplit>,
): boolean {
  const needs = needsOf(pipeline, jobId);
  if (
    needs.some(
      (need) =>
        splitOf(need)?.paths.some((path) => path.jobId === jobId) ?? false,
    )
  )
    return true;
  const condition: unknown = pipeline.jobs[jobId]?.if;
  const guard =
    typeof condition === 'string' ? ROUTE_GUARD.exec(condition) : null;
  const router = guard?.[1];
  const key = guard?.[2];
  const label = guard?.[3];
  if (
    router === undefined ||
    key === undefined ||
    label === undefined ||
    !needs.includes(router)
  )
    return false;
  const outputs: unknown = pipeline.jobs[router]?.outputs;
  const template: unknown =
    typeof outputs === 'object' && outputs !== null && key in outputs
      ? Object.entries(outputs).find(([name]) => name === key)?.[1]
      : undefined;
  const routerId =
    typeof template === 'string' ? ROUTE_OUTPUT.exec(template)?.[1] : undefined;
  const steps: unknown = pipeline.jobs[router]?.steps;
  const routerStep: unknown =
    routerId !== undefined && Array.isArray(steps)
      ? steps.find(
          (step: unknown) =>
            typeof step === 'object' &&
            step !== null &&
            'id' in step &&
            step.id === routerId &&
            'uses' in step &&
            step.uses === SPLIT_ROUTER_USES,
        )
      : undefined;
  return routeLabels(routerStep).includes(label);
}

function routeLabels(step: unknown): readonly string[] {
  if (typeof step !== 'object' || step === null || !('with' in step)) return [];
  const inputs: unknown = step.with;
  const routes: unknown =
    typeof inputs === 'object' && inputs !== null && 'routes' in inputs
      ? inputs.routes
      : undefined;
  if (typeof routes !== 'string') return [];
  try {
    return parseRouterRoutes(routes);
  } catch {
    return [];
  }
}

const NEEDS_STATUS = /(?<![A-Za-z0-9_.])(?:success|failure|cancelled)\s*\(/;
const DEFAULT_SUCCESS = /^\s*success\s*\(\s*\)\s*(?:&&|$)/;

function readsNeedsStatus(condition: unknown): boolean {
  if (typeof condition !== 'string') return false;
  const bare = withoutLiterals(condition, false);
  const rest = bare.replace(DEFAULT_SUCCESS, '');
  if (rest === bare) return NEEDS_STATUS.test(bare);
  return NEEDS_STATUS.test(rest) || hasTopLevelOr(rest);
}

function hasTopLevelOr(expression: string): boolean {
  let depth = 0;
  for (let index = 0; index < expression.length; index += 1) {
    const char = expression[index];
    if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && char === '|' && expression[index + 1] === '|')
      return true;
  }
  return false;
}

function needsOf(pipeline: Pipeline, jobId: string): readonly string[] {
  return [
    ...new Set(
      normalizeNeeds(pipeline.jobs[jobId]?.needs).filter(
        (need: unknown): need is string => typeof need === 'string',
      ),
    ),
  ];
}

export function workflowJobStructure(
  pipeline: Pipeline,
  jobId: string,
): WorkflowJobStructure {
  const job = pipeline.jobs[jobId];
  const needs = needsOf(pipeline, jobId);
  const read = needsReadBy(job);
  const readsAll = read.whole || readsNeedsStatus(job?.if);
  const readNeeds = new Set(
    needs.filter((need) => readsAll || read.ids.has(need)),
  );
  const waiting = new Map<string, string[]>();
  for (const otherId of Object.keys(pipeline.jobs))
    for (const need of needsOf(pipeline, otherId))
      waiting.set(need, [...(waiting.get(need) ?? []), otherId]);
  const dependents = new Set<string>();
  const pending = [...(waiting.get(jobId) ?? [])];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (dependents.has(next)) continue;
    dependents.add(next);
    pending.push(...(waiting.get(next) ?? []));
  }
  const splits = new Map<string, ReturnType<typeof readWorkflowSplit>>();
  const splitOf = (
    routerJobId: string,
  ): ReturnType<typeof readWorkflowSplit> => {
    if (!splits.has(routerJobId))
      splits.set(routerJobId, readWorkflowSplit(pipeline, routerJobId));
    return splits.get(routerJobId) ?? null;
  };
  const pathJobs = new Set(
    Object.keys(pipeline.jobs).filter((otherId) =>
      isPathJob(pipeline, otherId, splitOf),
    ),
  );
  return {
    readNeeds,
    dependents,
    splitPath: pathJobs.has(jobId),
    pathJobs,
  };
}
