import {
  normalizeNeeds,
  type Job,
  type Pipeline,
  type Step,
} from '@canopy/execution-engine/types/pipeline';

export function builtinActionPath(uses: string): string | undefined {
  const [scope, ...parts] = uses.split('/');
  if (scope !== 'builtin') return undefined;
  const segments: string[] = [];
  for (const segment of parts.join('/').trim().split(/[\\/]/)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return segments.join('/');
}

function isSet(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

export function isShellSurfaceStep(step: Step): boolean {
  if (step.run !== undefined) return true;
  if (step.uses === undefined) return false;
  if (builtinActionPath(step.uses) !== 'run-pipeline') return false;
  return isSet(step.with?.pipeline) || isSet(step.with?.pipeline_yaml);
}

export function shellStepKey(jobId: string, index: number): string {
  return `${jobId}\0${index}`;
}

const MAX_COMPARED_NODES = 100_000;

const MAX_COMPARED_CHARACTERS = 5_000_000;

function comparable(document: unknown): boolean {
  const pending: unknown[] = [document];
  let visited = 0;
  let characters = 0;
  while (pending.length > 0) {
    visited += 1;
    if (visited > MAX_COMPARED_NODES) return false;
    const value = pending.pop();
    if (typeof value === 'number' && !Number.isFinite(value)) return false;
    if (typeof value === 'string') {
      characters += value.length;
      if (characters > MAX_COMPARED_CHARACTERS) return false;
    } else if (Array.isArray(value))
      for (const entry of value) pending.push(entry);
    else if (value !== null && typeof value === 'object')
      for (const [key, entry] of Object.entries(value)) {
        characters += key.length;
        if (characters > MAX_COMPARED_CHARACTERS) return false;
        pending.push(entry);
      }
  }
  return true;
}

function exact(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (typeof entry === 'string') return `s${entry}`;
    if (typeof entry === 'number' && !Number.isFinite(entry))
      return `n${String(entry)}`;
    return entry;
  });
}

function hasJob(jobs: Pipeline['jobs'], id: string): boolean {
  return Object.prototype.hasOwnProperty.call(jobs, id);
}

function jobOf(jobs: Pipeline['jobs'], id: string): Job | undefined {
  return hasJob(jobs, id) ? jobs[id] : undefined;
}

function same(a: unknown, b: unknown): boolean {
  return exact(a) === exact(b);
}

function without(
  value: object,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !keys.includes(key)),
  );
}

const PIPELINE_LABELS = ['name', 'description', 'icon', 'jobs'] as const;
const JOB_LABELS = ['name', 'steps'] as const;

function runtimeStepIds(job: Job): string[] {
  const used = new Set<string>();
  for (const step of job.steps) if (step.id) used.add(step.id);
  let next = 0;
  return job.steps.map((step) => {
    if (step.id) return step.id;
    let id = `__auto_step_${next}`;
    while (used.has(id)) {
      next += 1;
      id = `__auto_step_${next}`;
    }
    used.add(id);
    next += 1;
    return id;
  });
}

const MAX_DEPENDENCY_VISITS = 200_000;

interface VisitBudget {
  left: number;
}

function spend(budget: VisitBudget): boolean {
  budget.left -= 1;
  return budget.left >= 0;
}

function hasMatrix(job: Job | undefined): boolean {
  return job?.strategy !== undefined && job.strategy !== null;
}

function dependents(pipeline: Pipeline): Map<string, string[]> {
  const waiting = new Map<string, string[]>();
  for (const [id, job] of Object.entries(pipeline.jobs))
    for (const neededId of normalizeNeeds(job.needs)) {
      const list = waiting.get(neededId);
      if (list) list.push(id);
      else waiting.set(neededId, [id]);
    }
  return waiting;
}

function downstreamJobs(
  pipeline: Pipeline,
  waiting: Map<string, string[]>,
  jobId: string,
  budget: VisitBudget,
): Set<string> | null {
  const downstream = new Set<string>();
  const pending = [jobId];
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined) break;
    for (const next of waiting.get(id) ?? []) {
      if (!spend(budget)) return null;
      if (!downstream.has(next)) {
        downstream.add(next);
        if (!hasMatrix(jobOf(pipeline.jobs, next))) pending.push(next);
      }
    }
  }
  return downstream;
}

function sharedJobOrder(pipeline: Pipeline, other: Pipeline): string[] {
  return Object.keys(pipeline.jobs).filter((id) => hasJob(other.jobs, id));
}

function changedJobs(content: Pipeline, baseline: Pipeline): string[] {
  const ids = new Set([
    ...Object.keys(content.jobs),
    ...Object.keys(baseline.jobs),
  ]);
  return [...ids].filter(
    (id) => !same(jobOf(content.jobs, id), jobOf(baseline.jobs, id)),
  );
}

function waitingCounts(
  pipeline: Pipeline,
  changed: readonly string[],
  budget: VisitBudget,
): Map<string, number> | null {
  const counts = new Map<string, number>();
  const visited = new Set<string>();
  for (const start of changed) {
    if (!hasJob(pipeline.jobs, start)) continue;
    visited.clear();
    visited.add(start);
    const pending = [start];
    while (pending.length > 0) {
      const id = pending.pop();
      const job = id === undefined ? undefined : jobOf(pipeline.jobs, id);
      if (!job) continue;
      if (id !== start && hasMatrix(job)) continue;
      for (const neededId of normalizeNeeds(job.needs)) {
        if (!spend(budget)) return null;
        if (!visited.has(neededId)) {
          visited.add(neededId);
          counts.set(neededId, (counts.get(neededId) ?? 0) + 1);
          pending.push(neededId);
        }
      }
    }
  }
  return counts;
}

function changedJobsFollow(
  content: Pipeline,
  baseline: Pipeline,
  changed: readonly string[],
  candidateCount: number,
): (jobId: string) => boolean {
  if (changed.length === 0) return () => true;
  const versions = [content, baseline];
  const budget: VisitBudget = { left: MAX_DEPENDENCY_VISITS };
  if (changed.length <= candidateCount) {
    const counted: Array<{
      counts: Map<string, number>;
      present: Set<string>;
    }> = [];
    for (const pipeline of versions) {
      const counts = waitingCounts(pipeline, changed, budget);
      if (!counts) return () => false;
      counted.push({
        counts,
        present: new Set(changed.filter((id) => hasJob(pipeline.jobs, id))),
      });
    }
    return (jobId) =>
      counted.every(
        ({ counts, present }) =>
          (counts.get(jobId) ?? 0) ===
          present.size - (present.has(jobId) ? 1 : 0),
      );
  }
  const waiting = versions.map(dependents);
  return (jobId) => {
    const downstream: Array<Set<string>> = [];
    for (const [index, graph] of waiting.entries()) {
      const pipeline = versions[index];
      if (!pipeline) return false;
      const jobs = downstreamJobs(pipeline, graph, jobId, budget);
      if (!jobs) return false;
      downstream.push(jobs);
    }
    return changed.every(
      (id) =>
        id === jobId ||
        versions.every(
          (pipeline, index) =>
            !hasJob(pipeline.jobs, id) || downstream[index]?.has(id) === true,
        ),
    );
  };
}

function runsStepsAgain(job: Job): boolean {
  const retries = job.max_retries;
  const iterations = job.max_iterations;
  return (
    !(retries === undefined || retries === null || retries === 0) ||
    !(iterations === undefined || iterations === null || iterations === 1) ||
    !(job.strategy === undefined || job.strategy === null)
  );
}

export function trustedShellSteps(
  content: Pipeline,
  baseline: Pipeline,
): ReadonlySet<string> {
  const trusted = new Set<string>();
  if (!comparable(content) || !comparable(baseline)) return trusted;
  if (
    !same(without(content, PIPELINE_LABELS), without(baseline, PIPELINE_LABELS))
  )
    return trusted;
  if (
    !same(sharedJobOrder(content, baseline), sharedJobOrder(baseline, content))
  )
    return trusted;
  const candidates: Array<[string, Job, Job]> = [];
  for (const [jobId, job] of Object.entries(content.jobs)) {
    if (!Array.isArray(job.steps) || !job.steps.some(isShellSurfaceStep))
      continue;
    const baselineJob = jobOf(baseline.jobs, jobId);
    if (!baselineJob || !Array.isArray(baselineJob.steps)) continue;
    if (!same(without(job, JOB_LABELS), without(baselineJob, JOB_LABELS)))
      continue;
    if (!same(runtimeStepIds(job), runtimeStepIds(baselineJob))) continue;
    if (runsStepsAgain(job) && !same(job.steps, baselineJob.steps)) continue;
    candidates.push([jobId, job, baselineJob]);
  }
  if (candidates.length === 0) return trusted;
  const othersAfter = changedJobsFollow(
    content,
    baseline,
    changedJobs(content, baseline),
    candidates.length,
  );
  for (const [jobId, job, baselineJob] of candidates) {
    if (!othersAfter(jobId)) continue;
    for (const [index, step] of job.steps.entries()) {
      if (!same(step, baselineJob.steps[index])) break;
      if (isShellSurfaceStep(step)) trusted.add(shellStepKey(jobId, index));
    }
  }
  return trusted;
}
