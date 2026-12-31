import type { PipelineUsageIdentity } from '@canopy/desktop-shared/types';
import type { NormalizedStep } from '@canopy/execution-engine/types/pipeline';
import type { PipelineRunUsageEvent } from '@canopy/execution-engine/types/observability';
import type {
  ExecutionEvent,
  ExecutionState,
  JobResult,
  StepResult,
} from '@canopy/execution-engine/node/pipelines/executor';
import {
  getExecutionRunDurationMs,
  logicalJobIdForPhysicalJob,
} from '@canopy/execution-engine/node/pipelines/executor';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { emitPipelineRunCompletion } from '../lib/pipeline-run-completion-emitter';
import { resolveAction } from './action-resolver';

const BUNDLED_AGENT_ACTION_REFS = new Set([
  'builtin/agent-loop',
  'builtin/agent-prompt',
  'builtin/agent-resume',
  'builtin/coder',
  'builtin/complexity-assessor',
  'builtin/context-discovery',
  'builtin/discovery',
  'builtin/greenfield-detection',
  'builtin/historical-context',
  'builtin/parallel-agents',
  'builtin/plan-validation',
  'builtin/plan-with-review',
  'builtin/planner',
  'builtin/qa-fixer',
  'builtin/qa-reviewer',
  'builtin/quality-gate',
  'builtin/requirements-from-task',
  'builtin/requirements-interactive',
  'builtin/router',
  'builtin/spec-critic',
  'builtin/spec-gatherer',
  'builtin/spec-quick',
  'builtin/spec-researcher',
  'builtin/spec-validation',
  'builtin/spec-writer',
]);

function buildPipelineUsageIdentity(
  state: ExecutionState,
): PipelineUsageIdentity {
  const pipelineId = state.pipeline_id;
  const name = state.pipeline_snapshot.name;
  const locator = state.pipeline_preference_locator;

  if (locator?.type === 'stored') {
    return {
      key: `stored:${locator.source}:${locator.value}`,
      id: pipelineId,
      name,
      source: locator.source,
    };
  }
  if (locator?.type === 'file') {
    return {
      key: `file:${locator.value}`,
      id: pipelineId,
      name,
      source: 'project',
    };
  }
  if (locator?.type === 'shared') {
    return {
      key: `shared:${locator.value}`,
      id: pipelineId,
      name,
      source: 'shared',
    };
  }
  if (state.shared_pipeline_source) {
    return {
      key: `shared:${state.shared_pipeline_source.serverId}:${state.shared_pipeline_source.remoteId}`,
      id: pipelineId,
      name,
      source: 'shared',
    };
  }
  return {
    key: `inline:${pipelineId}`,
    id: pipelineId,
    name,
    source: 'inline',
  };
}

const agentPipelineStepCache = new Map<string, boolean>();

function isAgentPipelineStep(step: NormalizedStep, repoPath?: string): boolean {
  if (step.log_format_hint === 'agent') return true;
  if (!step.uses) return false;
  if (BUNDLED_AGENT_ACTION_REFS.has(step.uses)) return true;
  if (step.uses.startsWith('builtin/')) return false;

  const cacheKey = `${repoPath ?? ''}\0${step.uses}`;
  const cached = agentPipelineStepCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const isAgent =
      resolveAction(step.uses, repoPath)?.log_format_hint === 'agent';
    agentPipelineStepCache.set(cacheKey, isAgent);
    return isAgent;
  } catch {
    return false;
  }
}

function isExecutedStep(result: StepResult): boolean {
  return (
    result.status !== 'pending' &&
    result.status !== 'skipped' &&
    result.started_at !== undefined
  );
}

const MAX_PARALLEL_AGENT_WIDTH = 10_000;

function parallelAgentWidth(result: StepResult): number {
  const parseCount = (value: string | undefined): number | undefined => {
    if (value === undefined || value.trim() === '') return undefined;
    const count = Number(value);
    return Number.isFinite(count) ? Math.max(0, count) : undefined;
  };
  const successCount = parseCount(result.outputs.success_count);
  const failureCount = parseCount(result.outputs.failure_count);
  if (successCount === undefined || failureCount === undefined) {
    return 1;
  }
  return Math.min(
    MAX_PARALLEL_AGENT_WIDTH,
    Math.floor(successCount + failureCount),
  );
}

function countAgentStepsInMap(
  steps: NormalizedStep[],
  results: Record<string, StepResult>,
  repoPath?: string,
): number {
  let count = 0;
  for (const step of steps) {
    const result = results[step.id];
    if (!result || !isExecutedStep(result)) continue;

    const isAgent =
      result.log_format_hint === 'agent' ||
      result.agent_provider !== undefined ||
      isAgentPipelineStep(step, repoPath);
    if (!isAgent) continue;

    count +=
      step.uses === 'builtin/parallel-agents' ? parallelAgentWidth(result) : 1;
  }
  return count;
}

function countAgentStepsInJob(
  job: JobResult,
  steps: NormalizedStep[],
  repoPath?: string,
): number {
  let count = 0;
  for (const retry of job.retry_history ?? []) {
    for (const iteration of retry.iteration_history ?? []) {
      count += countAgentStepsInMap(steps, iteration.steps, repoPath);
    }
    count += countAgentStepsInMap(steps, retry.steps, repoPath);
  }
  for (const iteration of job.iteration_history ?? []) {
    count += countAgentStepsInMap(steps, iteration.steps, repoPath);
  }
  if (job.status === 'restarting') {
    return count;
  }
  return count + countAgentStepsInMap(steps, job.steps, repoPath);
}

function countPipelineAgentSteps(state: ExecutionState): number {
  let count = 0;
  for (const [physicalJobId, job] of Object.entries(state.jobs)) {
    const logicalJobId = logicalJobIdForPhysicalJob(state, physicalJobId);
    const definition =
      state.job_definitions?.[physicalJobId] ??
      state.pipeline_snapshot.jobs[logicalJobId];
    if (!definition) continue;
    count += countAgentStepsInJob(job, definition.steps, state.repo_path);
  }
  return count;
}

export function recordPipelineUsageEvent(event: ExecutionEvent): void {
  if (
    event.type !== 'execution.started' &&
    event.type !== 'execution.completed' &&
    event.type !== 'execution.cancelled' &&
    event.type !== 'execution.failed'
  ) {
    return;
  }

  const state = event.state;
  if (!state.project_id || state.hidden) return;

  const isStarted = event.type === 'execution.started';
  const completedAt = state.completed_at;
  const startedAt = state.started_at;
  const startedMs = Date.parse(startedAt);
  const completedMs = completedAt ? Date.parse(completedAt) : Number.NaN;
  const jobs = Object.values(state.jobs);
  const steps = jobs.flatMap((job) => Object.values(job.steps));
  const retryCount = jobs.reduce((sum, job) => sum + (job.retry_count ?? 0), 0);
  const pipeline = buildPipelineUsageIdentity(state);

  const usageEvent: PipelineRunUsageEvent = {
    version: 1,
    id: isStarted
      ? `pipeline-run-started:${state.id}`
      : `pipeline-run-completed:${state.id}`,
    type: isStarted ? 'pipeline_run_started' : 'pipeline_run_completed',
    timestamp: isStarted ? startedAt : (completedAt ?? event.timestamp),
    workspaceId: state.project_id,
    worktreeId: state.worktree_id,
    provider: 'pipeline',
    initiationSource:
      state.trigger_source?.kind === 'hook'
        ? 'hook'
        : (state.initiation_source ?? 'user'),
    pipelineExecutionId: state.id,
    pipeline,
    pipelineId: pipeline.id,
    pipelineName: pipeline.name,
    pipelineIdentityKey: pipeline.key,
    eventName: state.event_name,
    triggerSource: state.trigger_source?.kind,
    runStartedAt: startedAt,
    ...(isStarted ? {} : { runCompletedAt: completedAt }),
    ...(!isStarted &&
    completedAt &&
    Number.isFinite(startedMs) &&
    Number.isFinite(completedMs)
      ? { runDurationMs: getExecutionRunDurationMs(state) }
      : {}),
    status: isStarted
      ? 'running'
      : state.status === 'success' ||
          state.status === 'failure' ||
          state.status === 'cancelled'
        ? state.status
        : undefined,
    jobCount: jobs.length,
    stepCount: steps.length,
    ...(isStarted ? {} : { agentStepCount: countPipelineAgentSteps(state) }),
    retryCount,
    parentExecutionId: state.parent_execution_id,
    rerunSourceId: state.rerun_source_id,
    hidden: state.hidden,
  };

  getExecutionObservabilityIngest().recordUsageMetricEvent(usageEvent);
  if (!isStarted && state.worktree_id) {
    emitPipelineRunCompletion({
      projectId: state.project_id,
      worktreeId: state.worktree_id,
      event: usageEvent,
    });
  }
}
