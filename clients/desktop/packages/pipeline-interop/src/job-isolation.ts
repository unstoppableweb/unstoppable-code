import type { Job, Step } from './document';

export const PIPELINE_JOB_ISOLATIONS = ['shared', 'read_only'] as const;
export type PipelineJobIsolation = (typeof PIPELINE_JOB_ISOLATIONS)[number];

const REFUSED_BUILTIN_ACTIONS: ReadonlyMap<string, string> = new Map([
  ['run-pipeline', 'starts a child workflow'],
  ['request-input', 'pauses for input'],
  ['git-commit-push', 'commits and pushes the workspace'],
  ['github-create-pr', 'pushes the workspace and opens a pull request'],
  ['memory', "reads and writes the run's memory"],
  ['memory-read', "reads the run's memory"],
  ['memory-write', "writes the run's memory"],
  ['coder', 'edits the workspace'],
  ['qa-fixer', 'edits the workspace'],
  ['create-worktree', 'is a host step'],
  ['create-project-entry', 'is a host step'],
  ['create-bot-entry', 'is a host step'],
  ['move-to-group', 'is a host step'],
  ['send-agent-message', 'is a host step'],
  ['wait-for-agent-reply', 'is a host step'],
  ['browser-actions', 'acts on websites'],
]);

const READ_ONLY_PERMISSION_PRESETS: ReadonlySet<string> = new Set([
  'none',
  'read_only',
  'plan',
]);

function readOnlyStepProblem(step: Step): string | null {
  const uses = step.uses?.trim();
  if (uses?.startsWith('builtin/')) {
    const refused = REFUSED_BUILTIN_ACTIONS.get(uses.slice('builtin/'.length));
    if (refused !== undefined) return `uses ${uses}, which ${refused}`;
  }
  const preset = step.with?.permission_preset;
  if (preset === undefined) return null;
  if (typeof preset !== 'string' || !READ_ONLY_PERMISSION_PRESETS.has(preset))
    return `sets permission_preset "${String(preset)}"; a read-only job's agents use none, read_only or plan`;
  return null;
}

export function normalizePipelineJobIsolation(
  jobKey: string,
  job: Job,
  stepIds: readonly string[],
): PipelineJobIsolation {
  const value: unknown = job.isolation;
  if (value === undefined || value === null || value === 'shared')
    return 'shared';
  if (value !== 'read_only') {
    throw new Error(
      `Job "${jobKey}" has invalid isolation ${JSON.stringify(value)}: use shared or read_only`,
    );
  }
  const problems = job.steps.flatMap((step, index) => {
    const problem = readOnlyStepProblem(step);
    return problem === null
      ? []
      : [`step "${stepIds[index] ?? String(index)}" ${problem}`];
  });
  if (problems.length > 0) {
    throw new Error(
      `Job "${jobKey}" is isolation: read_only, but ${problems.join('; ')}`,
    );
  }
  return 'read_only';
}
