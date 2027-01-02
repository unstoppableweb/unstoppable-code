import {
  getJobOrder,
  normalizeNeeds,
  type Job,
  type Pipeline,
  type Step,
} from './document';
import { readWorkflowSplit, routerLacksInput } from './workflow-designer-split';

export type WorkflowStackUnsupportedReason =
  | 'matrix'
  | 'condition'
  | 'graph'
  | 'invalid'
  | 'size';

export interface WorkflowStackStepCard {
  readonly kind: 'step';
  readonly key: string;
  readonly jobId: string;
  readonly stepIndex: number;
  readonly id?: string;
  readonly name?: string;
  readonly uses?: string;
  readonly script: boolean;
  readonly condition?: string;
  readonly jobCondition?: string;
  readonly split?: true;
}

export interface WorkflowStackEmptyJob {
  readonly kind: 'empty-job';
  readonly key: string;
  readonly jobId: string;
  readonly name: string;
  readonly jobCondition?: string;
}

export interface WorkflowStackColumn {
  readonly key: string;
  readonly label: string;
  readonly jobIds: readonly string[];
  readonly nodes: readonly WorkflowStackNode[];
}

export interface WorkflowStackParallel {
  readonly kind: 'parallel';
  readonly key: string;
  readonly columns: readonly WorkflowStackColumn[];
}

export interface WorkflowStackPath {
  readonly key: string;
  readonly label: string;
  readonly jobId: string;
  readonly nodes: readonly WorkflowStackNode[];
}

export interface WorkflowStackPaths {
  readonly kind: 'paths';
  readonly key: string;
  readonly jobId: string;
  readonly routerStepIndex: number;
  readonly paths: readonly WorkflowStackPath[];
  readonly missingInput: boolean;
}

export interface WorkflowStackGroupJob {
  readonly jobId: string;
  readonly editable: boolean;
  readonly name: string;
  readonly after: readonly string[];
  readonly condition?: string;
  readonly cycle?: true;
  readonly matrix?: true;
  readonly unreadableSteps?: true;
  readonly nodes: readonly (WorkflowStackStepCard | WorkflowStackEmptyJob)[];
}

export interface WorkflowStackUnsupported {
  readonly kind: 'unsupported';
  readonly key: string;
  readonly jobIds: readonly string[];
  readonly jobNames: readonly string[];
  readonly reason: WorkflowStackUnsupportedReason;
  readonly layers: readonly (readonly WorkflowStackGroupJob[])[];
}

export type WorkflowStackNode =
  | WorkflowStackStepCard
  | WorkflowStackEmptyJob
  | WorkflowStackParallel
  | WorkflowStackPaths
  | WorkflowStackUnsupported;

export interface WorkflowStack {
  readonly nodes: readonly WorkflowStackNode[];
}

const WRAPPED_EXPRESSION = /^\$\{\{([\s\S]*)\}\}$/;

function expressionBody(value: string): string {
  const trimmed = value.trim();
  const match = WRAPPED_EXPRESSION.exec(trimmed);
  return (match?.[1] ?? trimmed).trim();
}

function conditionText(value: unknown): string | undefined {
  if (value === '') return undefined;
  if (typeof value === 'string') return expressionBody(value);
  if (typeof value === 'boolean' || typeof value === 'number')
    return String(value);
  return undefined;
}

const QUOTED = String.raw`'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"`;
const LITERAL = String.raw`(?:${QUOTED}|true|false|\d+(?:\.\d+)?)`;
const IDENTIFIER = String.raw`[A-Za-z_][A-Za-z0-9_]*`;
const DOT = String.raw`\s*\.\s*`;

const SIMPLE_CONDITIONS: readonly RegExp[] = [
  /^(?:always|success|failure|cancelled)\(\)$/,
  /^(?:true|false)$/,
  new RegExp(String.raw`^inputs${DOT}${IDENTIFIER}\s*(?:==|!=)\s*${LITERAL}$`),
  new RegExp(
    String.raw`^needs${DOT}${IDENTIFIER}${DOT}result\s*(?:==|!=)\s*'[a-z_]+'$`,
  ),
];

const RESERVED_PROPERTY = /\.\s*(?:true|false|null)(?![A-Za-z0-9_])/;

const MAX_SIMPLE_CONDITION_LENGTH = 1000;

function blankQuotedLiterals(body: string): string | null {
  let out = '';
  let index = 0;
  while (index < body.length) {
    const quote = body[index];
    if (quote !== "'" && quote !== '"') {
      out += quote;
      index += 1;
      continue;
    }
    index += 1;
    while (index < body.length && body[index] !== quote)
      index += body[index] === '\\' ? 2 : 1;
    if (index >= body.length) return null;
    out += "''";
    index += 1;
  }
  return out;
}

function isSimpleCondition(body: string): boolean {
  if (body.length > MAX_SIMPLE_CONDITION_LENGTH) return false;
  const blanked = blankQuotedLiterals(body);
  return (
    blanked !== null &&
    !RESERVED_PROPERTY.test(blanked) &&
    SIMPLE_CONDITIONS.some((pattern) => pattern.test(body))
  );
}

function isWrappedCondition(value: unknown): boolean {
  return typeof value === 'string' && WRAPPED_EXPRESSION.test(value.trim());
}

function hasOwnCondition(job: Job | undefined): boolean {
  return conditionText(job?.if) !== undefined;
}

function hasShowableCondition(job: Job | undefined): boolean {
  if (isWrappedCondition(job?.if)) return false;
  const text = conditionText(job?.if);
  return text === undefined || isSimpleCondition(text);
}

function isStepRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTextOrAbsent(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function jobNameOf(job: Job | undefined, jobId: string): string {
  const name: unknown = job?.name;
  return typeof name === 'string' ? name : jobId;
}

function stepCondition(step: Step): { condition?: string } {
  if (typeof step.if === 'string' && step.if.trim() === '') return {};
  const condition = conditionText(step.if);
  return condition === undefined ? {} : { condition };
}

function authoredCondition(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'boolean' || typeof value === 'number')
    return String(value);
  return undefined;
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readOnlyCards(
  job: Job | undefined,
  jobId: string,
): readonly (WorkflowStackStepCard | WorkflowStackEmptyJob)[] {
  const steps: unknown = job?.steps;
  if (!Array.isArray(steps)) return [];
  if (steps.length === 0)
    return [
      {
        kind: 'empty-job',
        key: `job:${jobId}`,
        jobId,
        name: jobNameOf(job, jobId),
      },
    ];
  return steps.map((step: unknown, stepIndex): WorkflowStackStepCard => {
    const record = isStepRecord(step) ? step : {};
    const id = textOf(record['id']);
    const name = textOf(record['name']);
    const uses = textOf(record['uses']);
    const condition = authoredCondition(record['if']);
    return {
      kind: 'step',
      key: `step:${jobId}:${String(stepIndex)}`,
      jobId,
      stepIndex,
      ...(id !== undefined ? { id } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(uses !== undefined ? { uses } : {}),
      script: record['run'] !== undefined,
      ...(condition !== undefined ? { condition } : {}),
    };
  });
}

function ownNeeds(pipeline: Pipeline, jobId: string): readonly string[] {
  return [...new Set(normalizeNeeds(pipeline.jobs[jobId]?.needs))].filter(
    (need) => Object.prototype.hasOwnProperty.call(pipeline.jobs, need),
  );
}

function groupJob(
  pipeline: Pipeline,
  jobId: string,
  cyclic: ReadonlySet<string>,
): WorkflowStackGroupJob {
  const job = pipeline.jobs[jobId];
  const condition = authoredCondition(job?.if);
  const steps: unknown = job?.steps;
  return {
    jobId,
    editable:
      isTextOrAbsent(job?.name) &&
      Array.isArray(steps) &&
      steps.every(
        (step: unknown) =>
          isStepRecord(step) &&
          isTextOrAbsent(step['uses']) &&
          isTextOrAbsent(step['name']) &&
          isTextOrAbsent(step['id']),
      ),
    name: jobNameOf(job, jobId),
    after: [...new Set(normalizeNeeds(job?.needs))].map((need) =>
      Object.prototype.hasOwnProperty.call(pipeline.jobs, need)
        ? jobNameOf(pipeline.jobs[need], need)
        : need,
    ),
    ...(condition !== undefined ? { condition } : {}),
    ...(cyclic.has(jobId) ? { cycle: true as const } : {}),
    ...(job?.strategy !== undefined ? { matrix: true as const } : {}),
    ...(Array.isArray(job?.steps) ? {} : { unreadableSteps: true as const }),
    nodes: readOnlyCards(job, jobId),
  };
}

function componentsOf(
  pipeline: Pipeline,
  jobIds: readonly string[],
): {
  readonly componentOf: ReadonlyMap<string, string>;
  readonly cyclic: ReadonlySet<string>;
} {
  const inGroup = new Set(jobIds);
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const componentOf = new Map<string, string>();
  const cyclic = new Set<string>();
  const visit = (jobId: string): void => {
    index.set(jobId, index.size);
    low.set(jobId, index.get(jobId) ?? 0);
    stack.push(jobId);
    onStack.add(jobId);
    for (const need of ownNeeds(pipeline, jobId)) {
      if (!inGroup.has(need)) continue;
      if (need === jobId) cyclic.add(jobId);
      if (!index.has(need)) {
        visit(need);
        low.set(jobId, Math.min(low.get(jobId) ?? 0, low.get(need) ?? 0));
      } else if (onStack.has(need)) {
        low.set(jobId, Math.min(low.get(jobId) ?? 0, index.get(need) ?? 0));
      }
    }
    if (low.get(jobId) !== index.get(jobId)) return;
    const component: string[] = [];
    for (;;) {
      const member = stack.pop();
      if (member === undefined) break;
      onStack.delete(member);
      component.push(member);
      if (member === jobId) break;
    }
    for (const member of component) componentOf.set(member, jobId);
    if (component.length > 1)
      for (const member of component) cyclic.add(member);
  };
  for (const jobId of jobIds) if (!index.has(jobId)) visit(jobId);
  return { componentOf, cyclic };
}

function groupLayers(
  pipeline: Pipeline,
  jobIds: readonly string[],
): readonly (readonly WorkflowStackGroupJob[])[] {
  const { componentOf, cyclic } = componentsOf(pipeline, jobIds);
  const members = new Map<string, string[]>();
  for (const jobId of jobIds) {
    const component = componentOf.get(jobId) ?? jobId;
    members.set(component, [...(members.get(component) ?? []), jobId]);
  }
  const depths = new Map<string, number>();
  const depthOf = (component: string): number => {
    const known = depths.get(component);
    if (known !== undefined) return known;
    let depth = 0;
    for (const member of members.get(component) ?? [])
      for (const need of ownNeeds(pipeline, member)) {
        const from = componentOf.get(need);
        if (from !== undefined && from !== component)
          depth = Math.max(depth, depthOf(from) + 1);
      }
    depths.set(component, depth);
    return depth;
  };
  const layers: WorkflowStackGroupJob[][] = [];
  for (const jobId of jobIds) {
    const depth = depthOf(componentOf.get(jobId) ?? jobId);
    while (layers.length <= depth) layers.push([]);
    layers[depth]?.push(groupJob(pipeline, jobId, cyclic));
  }
  return layers.filter((layer) => layer.length > 0);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((value) => set.has(value));
}

class StackBuilder {
  private readonly pipeline: Pipeline;
  private readonly jobs: Readonly<Record<string, Job>>;
  private readonly order: readonly string[];
  private readonly reducedNeeds = new Map<string, readonly string[]>();
  private readonly dependents = new Map<string, string[]>();
  private readonly placed = new Set<string>();
  private stoppedAtCondition = false;

  constructor(pipeline: Pipeline, order: readonly string[]) {
    this.pipeline = pipeline;
    this.jobs = pipeline.jobs;
    this.order = order;
    const implied = new Map<string, ReadonlySet<string>>();
    for (const jobId of order) {
      const needs = this.needsOf(jobId);
      const all = new Set<string>();
      if (!hasOwnCondition(this.jobs[jobId])) {
        for (const need of needs) {
          all.add(need);
          for (const ancestor of implied.get(need) ?? []) all.add(ancestor);
        }
      }
      implied.set(jobId, all);
      const reduced = hasOwnCondition(this.jobs[jobId])
        ? needs
        : needs.filter(
            (need) =>
              !needs.some(
                (other) =>
                  other !== need && (implied.get(other)?.has(need) ?? false),
              ),
          );
      this.reducedNeeds.set(jobId, reduced);
      for (const need of reduced) {
        const list = this.dependents.get(need) ?? [];
        list.push(jobId);
        this.dependents.set(need, list);
      }
    }
  }

  build(): WorkflowStack {
    const roots = this.order.filter(
      (jobId) => this.needsOf(jobId).length === 0,
    );
    const nodes: WorkflowStackNode[] = [];
    const [root] = roots;
    if (roots.length === 1 && root !== undefined) {
      nodes.push(...this.sequence(root).nodes);
    } else if (roots.length > 1 && this.canBranch(roots)) {
      const group = this.group(roots);
      if (group.join === null) {
        this.restorePlaced(group.placedBefore);
      } else {
        nodes.push(group.node);
        nodes.push(...this.sequence(group.join).nodes);
      }
    }
    const rest = this.order.filter((jobId) => !this.placed.has(jobId));
    if (rest.length > 0)
      nodes.push(
        this.unsupported(rest, this.stoppedAtCondition ? 'condition' : 'graph'),
      );
    return { nodes };
  }

  private canBranch(jobIds: readonly string[]): boolean {
    return jobIds.every((jobId) => hasShowableCondition(this.jobs[jobId]));
  }

  private restorePlaced(snapshot: ReadonlySet<string>): void {
    this.placed.clear();
    for (const jobId of snapshot) this.placed.add(jobId);
  }

  private needsOf(jobId: string): readonly string[] {
    return [...new Set(normalizeNeeds(this.jobs[jobId]?.needs))];
  }

  private reduced(jobId: string): readonly string[] {
    return this.reducedNeeds.get(jobId) ?? [];
  }

  private openDependents(jobId: string): readonly string[] {
    return (this.dependents.get(jobId) ?? []).filter(
      (dependent) => !this.placed.has(dependent),
    );
  }

  private nameOf(jobId: string): string {
    return jobNameOf(this.jobs[jobId], jobId);
  }

  private unsupported(
    jobIds: readonly string[],
    reason: WorkflowStackUnsupportedReason,
  ): WorkflowStackUnsupported {
    for (const jobId of jobIds) this.placed.add(jobId);
    return {
      kind: 'unsupported',
      key: `unsupported:${jobIds.join(',')}`,
      jobIds,
      jobNames: jobIds.map((jobId) => this.nameOf(jobId)),
      reason,
      layers: groupLayers(this.pipeline, jobIds),
    };
  }

  private stepsProblem(jobId: string): WorkflowStackUnsupportedReason | null {
    const job = this.jobs[jobId];
    if (!job) return 'invalid';
    if (job.strategy !== undefined) return 'matrix';
    if (
      !Array.isArray(job.steps) ||
      !isTextOrAbsent(job.name) ||
      job.steps.some(
        (step: unknown) =>
          !isStepRecord(step) ||
          !isTextOrAbsent(step.uses) ||
          !isTextOrAbsent(step.name) ||
          !isTextOrAbsent(step.id),
      )
    )
      return 'invalid';
    if (job.steps.some((step) => isWrappedCondition(step.if)))
      return 'condition';
    return null;
  }

  private emitJob(jobId: string, guarded = false): WorkflowStackNode[] {
    const job = this.jobs[jobId];
    const problem = this.stepsProblem(jobId);
    if (!job || problem !== null)
      return [this.unsupported([jobId], problem ?? 'invalid')];
    if (!guarded && isWrappedCondition(job.if))
      return [this.unsupported([jobId], 'condition')];
    let jobCondition: string | undefined;
    const jobIf = guarded ? undefined : conditionText(job.if);
    if (jobIf !== undefined) {
      if (!isSimpleCondition(jobIf))
        return [this.unsupported([jobId], 'condition')];
      jobCondition = jobIf;
    }
    this.placed.add(jobId);
    if (job.steps.length === 0) {
      return [
        {
          kind: 'empty-job',
          key: `job:${jobId}`,
          jobId,
          name: this.nameOf(jobId),
          ...(jobCondition !== undefined ? { jobCondition } : {}),
        },
      ];
    }
    return job.steps.map((step: Step, stepIndex): WorkflowStackStepCard => ({
      kind: 'step',
      key: `step:${jobId}:${String(stepIndex)}`,
      jobId,
      stepIndex,
      ...(step.id !== undefined ? { id: step.id } : {}),
      ...(step.name !== undefined ? { name: step.name } : {}),
      ...(step.uses !== undefined ? { uses: step.uses } : {}),
      script: step.run !== undefined,
      ...stepCondition(step),
      ...(stepIndex === 0 && jobCondition !== undefined
        ? { jobCondition }
        : {}),
    }));
  }

  private sequence(start: string): { nodes: WorkflowStackNode[]; end: string } {
    const nodes: WorkflowStackNode[] = [];
    let current = start;
    let previous = start;
    for (;;) {
      if (!hasShowableCondition(this.jobs[current])) {
        this.stoppedAtCondition = true;
        return { nodes, end: previous };
      }
      const cards = this.emitJob(current);
      nodes.push(...cards);
      previous = current;
      const paths = cards.some((card) => card.kind === 'unsupported')
        ? null
        : this.paths(current);
      if (paths !== null) {
        const routerKey = `step:${current}:${String(paths.routerStepIndex)}`;
        for (const [index, card] of nodes.entries())
          if (card.kind === 'step' && card.key === routerKey)
            nodes[index] = { ...card, split: true };
        nodes.push(paths);
        return { nodes, end: current };
      }
      const dependents = this.openDependents(current);
      if (dependents.length === 0) return { nodes, end: current };
      const from = current;
      const pure = dependents.every((dependent) =>
        sameSet(this.reduced(dependent), [from]),
      );
      if (!pure) return { nodes, end: current };
      const [only] = dependents;
      if (dependents.length === 1 && only !== undefined) {
        current = only;
        continue;
      }
      if (!this.canBranch(dependents)) return { nodes, end: current };
      const group = this.group(dependents);
      if (group.join === null) {
        this.restorePlaced(group.placedBefore);
        return { nodes, end: current };
      }
      nodes.push(group.node);
      current = group.join;
    }
  }

  private paths(jobId: string): WorkflowStackPaths | null {
    const split = readWorkflowSplit(this.pipeline, jobId);
    if (split === null) return null;
    if (
      split.paths.some(
        (path) =>
          this.placed.has(path.jobId) || this.stepsProblem(path.jobId) !== null,
      )
    )
      return null;
    const routerStep = this.jobs[jobId]?.steps[split.routerStepIndex];
    if (!routerStep) return null;
    return {
      kind: 'paths',
      key: `paths:${jobId}`,
      jobId,
      routerStepIndex: split.routerStepIndex,
      missingInput: routerLacksInput(routerStep),
      paths: split.paths.map((path) => ({
        key: `path:${path.jobId}`,
        label: path.label,
        jobId: path.jobId,
        nodes: this.emitJob(path.jobId, true),
      })),
    };
  }

  private group(starts: readonly string[]): {
    node: WorkflowStackParallel;
    join: string | null;
    placedBefore: ReadonlySet<string>;
  } {
    const placedBefore = new Set(this.placed);
    const columns: WorkflowStackColumn[] = [];
    const ends: string[] = [];
    for (const start of starts) {
      const before = new Set(this.placed);
      const column = this.sequence(start);
      columns.push({
        key: `column:${start}`,
        label: this.nameOf(start),
        jobIds: [...this.placed].filter((jobId) => !before.has(jobId)),
        nodes: column.nodes,
      });
      ends.push(column.end);
    }
    const endSet = new Set(ends);
    const followers = this.order.filter(
      (jobId) =>
        !this.placed.has(jobId) &&
        this.reduced(jobId).some((need) => endSet.has(need)),
    );
    const [join] = followers;
    return {
      node: { kind: 'parallel', key: `parallel:${starts.join(',')}`, columns },
      placedBefore,
      join:
        followers.length === 1 &&
        join !== undefined &&
        sameSet(this.reduced(join), ends)
          ? join
          : null,
    };
  }
}

function jobOrderOf(pipeline: Pipeline): string[] | null {
  const known = (need: string): boolean =>
    Object.prototype.hasOwnProperty.call(pipeline.jobs, need);
  const allKnown = Object.values(pipeline.jobs).every((job) =>
    normalizeNeeds(job.needs).every(known),
  );
  if (!allKnown) return null;
  try {
    return getJobOrder(pipeline);
  } catch {
    return null;
  }
}

const MAX_PROJECTED_JOBS = 400;
const MAX_PROJECTED_NEEDS = 4000;
const MAX_PROJECTED_STEPS = 4000;
const MAX_PROJECTED_OUTPUTS = 4000;

function countOf(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  return typeof value === 'object' && value !== null
    ? Object.keys(value).length
    : 0;
}

function withinProjectionBudget(pipeline: Pipeline): boolean {
  const jobs = Object.values(pipeline.jobs);
  if (jobs.length > MAX_PROJECTED_JOBS) return false;
  let needs = 0;
  let steps = 0;
  let outputs = 0;
  for (const job of jobs) {
    needs += normalizeNeeds(job.needs).length;
    steps += countOf(job.steps);
    outputs += countOf(job.outputs);
  }
  return (
    needs <= MAX_PROJECTED_NEEDS &&
    steps <= MAX_PROJECTED_STEPS &&
    outputs <= MAX_PROJECTED_OUTPUTS
  );
}

export function projectWorkflowStack(pipeline: Pipeline): WorkflowStack {
  const allJobIds = Object.keys(pipeline.jobs);
  if (!withinProjectionBudget(pipeline)) {
    return {
      nodes: [
        {
          kind: 'unsupported',
          key: 'unsupported:size',
          jobIds: allJobIds,
          jobNames: allJobIds.map((jobId) =>
            jobNameOf(pipeline.jobs[jobId], jobId),
          ),
          reason: 'size',
          layers: [],
        },
      ],
    };
  }
  const order = jobOrderOf(pipeline);
  if (order === null) {
    if (allJobIds.length === 0) return { nodes: [] };
    return {
      nodes: [
        {
          kind: 'unsupported',
          key: `unsupported:${allJobIds.join(',')}`,
          jobIds: allJobIds,
          jobNames: allJobIds.map((jobId) =>
            jobNameOf(pipeline.jobs[jobId], jobId),
          ),
          reason: 'invalid',
          layers: groupLayers(pipeline, allJobIds),
        },
      ],
    };
  }
  return new StackBuilder(pipeline, order).build();
}

export function workflowStackEditableKeys(
  stack: WorkflowStack,
): ReadonlySet<string> {
  const keys = new Set<string>();
  const visit = (nodes: readonly WorkflowStackNode[]): void => {
    for (const node of nodes) {
      if (node.kind === 'step' || node.kind === 'empty-job') {
        keys.add(node.key);
        keys.add(`job:${node.jobId}`);
      } else if (node.kind === 'parallel')
        for (const column of node.columns) visit(column.nodes);
      else if (node.kind === 'paths')
        for (const path of node.paths) visit(path.nodes);
      else if (node.kind === 'unsupported')
        for (const layer of node.layers)
          for (const job of layer)
            if (job.editable) {
              keys.add(`job:${job.jobId}`);
              visit(job.nodes);
            }
    }
  };
  visit(stack.nodes);
  return keys;
}

export function workflowStackGroupJobs(
  stack: WorkflowStack,
): ReadonlySet<string> {
  const found = new Set<string>();
  const visit = (nodes: readonly WorkflowStackNode[]): void => {
    for (const node of nodes) {
      if (node.kind === 'unsupported')
        for (const jobId of node.jobIds) found.add(jobId);
      else if (node.kind === 'parallel')
        for (const column of node.columns) visit(column.nodes);
    }
  };
  visit(stack.nodes);
  return found;
}

export function workflowStackPathsOf(
  stack: WorkflowStack,
  jobId: string,
): WorkflowStackPaths | null {
  const visit = (
    nodes: readonly WorkflowStackNode[],
  ): WorkflowStackPaths | null => {
    for (const node of nodes) {
      if (node.kind === 'paths' && node.jobId === jobId) return node;
      if (node.kind === 'parallel')
        for (const column of node.columns) {
          const found = visit(column.nodes);
          if (found) return found;
        }
    }
    return null;
  };
  return visit(stack.nodes);
}

export function workflowStackPathJobs(
  stack: WorkflowStack,
): ReadonlySet<string> {
  const found = new Set<string>();
  const visit = (nodes: readonly WorkflowStackNode[]): void => {
    for (const node of nodes) {
      if (node.kind === 'paths')
        for (const path of node.paths) found.add(path.jobId);
      else if (node.kind === 'parallel')
        for (const column of node.columns) visit(column.nodes);
    }
  };
  visit(stack.nodes);
  return found;
}
