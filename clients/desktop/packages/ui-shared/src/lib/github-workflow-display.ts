type DagJobStatus =
  | 'pending'
  | 'running'
  | 'success'
  | 'failure'
  | 'paused'
  | 'cancelled'
  | 'skipped';
interface DagJobMeta {
  jobId: string;
  name: string;
  status: DagJobStatus | undefined;
  startedAt?: string;
  completedAt?: string;
}

export interface GitHubWorkflowRunRowJob {
  readonly jobId: string;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly htmlUrl: string;
  readonly createdAt?: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
}

export function githubWorkflowJobDagStatus(
  job: Pick<GitHubWorkflowRunRowJob, 'status' | 'conclusion'>,
): DagJobStatus | undefined {
  if (job.status === 'completed') {
    switch (job.conclusion) {
      case 'success':
        return 'success';
      case 'failure':
      case 'timed_out':
      case 'startup_failure':
        return 'failure';
      case 'cancelled':
        return 'cancelled';
      case 'skipped':
      case 'neutral':
      case 'stale':
        return 'skipped';
      case 'action_required':
        return 'paused';
      default:
        return undefined;
    }
  }
  if (job.status === 'in_progress') return 'running';
  if (
    job.status === 'queued' ||
    job.status === 'pending' ||
    job.status === 'waiting' ||
    job.status === 'requested'
  ) {
    return 'pending';
  }
  return undefined;
}

export interface GitHubWorkflowRunRowGraphJob {
  readonly id: string;
  readonly template: string;
  readonly names: readonly string[];
  readonly needs: readonly string[];
  readonly dynamic: boolean;
}

export interface GitHubWorkflowRunRowGraph {
  readonly sha?: string;
  readonly jobs: readonly GitHubWorkflowRunRowGraphJob[];
}

export interface GitHubWorkflowDefinitionTiers {
  tiers: string[][];
  jobs: Record<string, DagJobMeta>;
  unplaced: string[];
}

export const GITHUB_PLACEHOLDER_JOB_PREFIX = 'definition:';

const EXPRESSION_SPLIT = /\$\{\{[^}]*\}\}/g;
const HAS_EXPRESSION = /\$\{\{[^}]*\}\}/;

function templateMatcher(
  template: string,
): ((value: string) => boolean) | undefined {
  const parts = template.split(EXPRESSION_SPLIT);
  if (parts.length === 1) return (value): boolean => value === template;
  if (!parts.some((part) => part.length > 0)) return undefined;
  return (value): boolean => {
    const first = parts[0];
    if (!value.startsWith(first)) return false;
    let cursor = first.length;
    for (let index = 1; index < parts.length - 1; index += 1) {
      const part = parts[index];
      const found = value.indexOf(part, cursor);
      if (found < 0) return false;
      cursor = found + part.length;
    }
    const last = parts[parts.length - 1];
    const suffixStart = value.length - last.length;
    return suffixStart >= cursor && value.startsWith(last, suffixStart);
  };
}

function constantDynamicMatcher(template: string): (value: string) => boolean {
  const matrixPrefix = `${template} (`;
  const reusablePrefix = `${template} / `;
  return (value): boolean =>
    (value.startsWith(matrixPrefix) && value.endsWith(')')) ||
    value.startsWith(reusablePrefix);
}

export function githubWorkflowGraphDepths(
  jobs: readonly GitHubWorkflowRunRowGraphJob[],
): Map<string, number> {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const depth = (id: string): number => {
    const cached = depths.get(id);
    if (cached !== undefined) return cached;
    const job = byId.get(id);
    if (!job || visiting.has(id)) return 0;
    visiting.add(id);
    let value = 0;
    for (const need of job.needs) {
      if (byId.has(need)) value = Math.max(value, depth(need) + 1);
    }
    visiting.delete(id);
    depths.set(id, value);
    return value;
  };
  for (const job of jobs) depth(job.id);
  return depths;
}

function dagMeta(job: GitHubWorkflowRunRowJob): DagJobMeta {
  return {
    jobId: job.jobId,
    name: job.name,
    status: githubWorkflowJobDagStatus(job),
    ...(job.startedAt ? { startedAt: job.startedAt } : {}),
    ...(job.completedAt ? { completedAt: job.completedAt } : {}),
  };
}

export function githubWorkflowDefinitionTiers(
  graph: GitHubWorkflowRunRowGraph,
  observed: readonly GitHubWorkflowRunRowJob[],
): GitHubWorkflowDefinitionTiers {
  const depths = githubWorkflowGraphDepths(graph.jobs);
  const jobs: Record<string, DagJobMeta> = {};
  const remaining = new Map(observed.map((job) => [job.jobId, job]));
  const takeByName = (name: string): GitHubWorkflowRunRowJob | undefined => {
    for (const job of Array.from(remaining.values())) {
      if (job.name === name) {
        remaining.delete(job.jobId);
        return job;
      }
    }
    return undefined;
  };
  const takeAllByName = (name: string): GitHubWorkflowRunRowJob[] => {
    const taken = Array.from(remaining.values()).filter(
      (job) => job.name === name,
    );
    for (const job of taken) remaining.delete(job.jobId);
    return taken;
  };
  const takeFirstByTemplate = (
    matches: (value: string) => boolean,
  ): GitHubWorkflowRunRowJob | undefined => {
    for (const job of Array.from(remaining.values())) {
      if (matches(job.name)) {
        remaining.delete(job.jobId);
        return job;
      }
    }
    return undefined;
  };
  const takeAllByTemplate = (
    matches: (value: string) => boolean,
  ): GitHubWorkflowRunRowJob[] => {
    const taken: GitHubWorkflowRunRowJob[] = [];
    for (const job of Array.from(remaining.values())) {
      if (matches(job.name)) taken.push(job);
    }
    for (const job of taken) remaining.delete(job.jobId);
    return taken;
  };

  const exactNameMatches = new Map<
    GitHubWorkflowRunRowGraphJob,
    Array<GitHubWorkflowRunRowJob | undefined>
  >();
  for (const graphJob of graph.jobs) {
    exactNameMatches.set(
      graphJob,
      graphJob.names.map((name) => takeByName(name)),
    );
  }
  const exactDynamicMatches = new Map<
    GitHubWorkflowRunRowGraphJob,
    GitHubWorkflowRunRowJob[]
  >();
  for (const graphJob of graph.jobs) {
    if (graphJob.dynamic) {
      exactDynamicMatches.set(graphJob, takeAllByName(graphJob.template));
    }
  }

  const placements: Array<{ tier: number; ids: string[] }> = [];
  let tierCount = 0;
  for (const graphJob of graph.jobs) {
    const tier = depths.get(graphJob.id) ?? 0;
    tierCount = Math.max(tierCount, tier + 1);
    const ids: string[] = [];
    const exactNames = exactNameMatches.get(graphJob) ?? [];
    graphJob.names.forEach((name, index) => {
      const matcher = HAS_EXPRESSION.test(name)
        ? templateMatcher(name)
        : undefined;
      const matched =
        exactNames[index] ??
        (matcher ? takeFirstByTemplate(matcher) : undefined);
      if (matched) {
        jobs[matched.jobId] = dagMeta(matched);
        ids.push(matched.jobId);
        return;
      }
      const placeholder = `${GITHUB_PLACEHOLDER_JOB_PREFIX}${graphJob.id}:${index}`;
      jobs[placeholder] = { jobId: placeholder, name, status: 'pending' };
      ids.push(placeholder);
    });
    if (graphJob.dynamic) {
      const matcher = HAS_EXPRESSION.test(graphJob.template)
        ? templateMatcher(graphJob.template)
        : constantDynamicMatcher(graphJob.template);
      const matched = [
        ...(exactDynamicMatches.get(graphJob) ?? []),
        ...(matcher ? takeAllByTemplate(matcher) : []),
      ];
      for (const job of matched) {
        jobs[job.jobId] = dagMeta(job);
        ids.push(job.jobId);
      }
      if (matched.length === 0) {
        const placeholder = `${GITHUB_PLACEHOLDER_JOB_PREFIX}${graphJob.id}`;
        jobs[placeholder] = {
          jobId: placeholder,
          name: graphJob.template,
          status: 'pending',
        };
        ids.push(placeholder);
      }
    }
    placements.push({ tier, ids });
  }

  const tiers: string[][] = Array.from({ length: tierCount }, () => []);
  for (const placement of placements)
    tiers[placement.tier].push(...placement.ids);
  const unplaced = Array.from(remaining.values()).map((job) => {
    jobs[job.jobId] = dagMeta(job);
    return job.jobId;
  });
  if (unplaced.length > 0) tiers.push(unplaced);
  return { tiers: tiers.filter((tier) => tier.length > 0), jobs, unplaced };
}

interface DatedJob {
  jobId: string;
  index: number;
  createdAt: number;
  completedAt: number | undefined;
}

function timestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function githubWorkflowJobTiers(
  jobs: readonly GitHubWorkflowRunRowJob[],
): string[][] {
  if (jobs.length === 0) return [];
  const dated: DatedJob[] = [];
  for (let index = 0; index < jobs.length; index += 1) {
    const job = jobs[index];
    const createdAt = timestampMs(job.createdAt);
    if (createdAt === undefined) return [jobs.map((entry) => entry.jobId)];
    dated.push({
      jobId: job.jobId,
      index,
      createdAt,
      completedAt: timestampMs(job.completedAt),
    });
  }
  dated.sort(
    (left, right) =>
      left.createdAt - right.createdAt || left.index - right.index,
  );

  const completed: Array<{ completedAt: number; tier: number }> = [];
  const placements = new Map<string, { index: number; tier: number }>();
  let tierCount = 0;
  for (const job of dated) {
    let tier = 0;
    for (const prior of completed) {
      if (prior.completedAt <= job.createdAt) {
        tier = Math.max(tier, prior.tier + 1);
      }
    }
    placements.set(job.jobId, { index: job.index, tier });
    tierCount = Math.max(tierCount, tier + 1);
    if (job.completedAt !== undefined) {
      completed.push({ completedAt: job.completedAt, tier });
    }
  }

  const tiers: string[][] = Array.from({ length: tierCount }, () => []);
  for (const [jobId, placement] of Array.from(placements.entries()).sort(
    (left, right) => left[1].index - right[1].index,
  )) {
    tiers[placement.tier].push(jobId);
  }
  return tiers;
}
