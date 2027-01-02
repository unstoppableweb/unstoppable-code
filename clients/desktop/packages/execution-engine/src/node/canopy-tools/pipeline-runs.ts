import type { PipelineExecutionAction } from '@canopy/agent-actions/families/pipeline-executions/index';
import type {
  AgentActionResponse,
  AgentJson,
} from '@canopy/agent-actions/response';
import { CanopyOperationError } from '@canopy/core-runtime';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { ExecutionState, ExecutionSummary } from '../../types/pipeline';
import {
  getExecutionPlanPath,
  type ExecutionArtifactContent,
} from '../pipelines/execution-artifacts';

const LIST_DEFAULT_LIMIT = 20;
const LIST_MAX_LIMIT = 100;
const CONTENT_DEFAULT_MAX_CHARS = 20_000;
const CONTENT_MAX_CHARS = 200_000;

export interface PipelineRunScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
  cwd: string;
  executionScope: 'worktree' | 'directory';
}

export interface PipelineRunSummary extends Pick<
  ExecutionSummary,
  | 'id'
  | 'pipeline_id'
  | 'pipeline_name'
  | 'status'
  | 'started_at'
  | 'completed_at'
  | 'project_id'
  | 'worktree_id'
  | 'has_report'
  | 'has_plan'
  | 'plan_modified'
  | 'initiator'
> {
  event_name?: string;
}

export interface PipelineRunSource {
  list: () => Promise<PipelineRunSummary[]>;
  load: (executionId: string) => Promise<ExecutionState | null>;
  readArtifact: (
    state: ExecutionState,
    kind: 'report' | 'plan',
  ) => Promise<ExecutionArtifactContent | null>;
}

type PipelineRunAction<T extends PipelineExecutionAction['type']> = Extract<
  PipelineExecutionAction,
  { type: T }
>;

export function clampLimit(
  value: number | undefined,
  defaultValue: number,
  maxValue: number,
): number {
  return value === undefined || !Number.isFinite(value)
    ? defaultValue
    : Math.max(1, Math.min(maxValue, Math.floor(value)));
}

export function fuzzyMatch(
  query: string | undefined,
  values: string[],
): boolean {
  const tokens = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = values.join(' ').toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function isAgentJson(value: unknown): value is AgentJson {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return true;
  if (Array.isArray(value)) return value.every(isAgentJson);
  return typeof value === 'object' && Object.values(value).every(isAgentJson);
}

export function toAgentJson(value: unknown): AgentJson {
  const cloned: unknown = JSON.parse(JSON.stringify(value));
  return isAgentJson(cloned) ? cloned : null;
}

function startedByChat(
  run: Pick<ExecutionState, 'project_id' | 'initiator'>,
  scope: PipelineRunScope,
): boolean {
  if (run.project_id !== undefined) return false;
  const initiator = run.initiator;
  if (initiator?.kind !== 'agent' && initiator?.kind !== 'app_advisor')
    return false;
  const chat = initiator.chat;
  return (
    chat !== undefined &&
    chat.projectId === scope.projectId &&
    chat.worktreeId === scope.worktreeId &&
    chat.chatId === scope.chatId
  );
}

export function pipelineRunBelongsTo(
  run: Pick<ExecutionState, 'project_id' | 'worktree_id' | 'initiator'>,
  scope: PipelineRunScope,
): boolean {
  if (startedByChat(run, scope)) return true;
  if (
    scope.executionScope === 'directory' &&
    scope.projectId !== STANDALONE_CHAT_PROJECT_ID
  )
    return run.project_id === scope.projectId;
  return (
    run.project_id === scope.projectId && run.worktree_id === scope.worktreeId
  );
}

function refused(
  code: 'not_found' | 'invalid_target',
  message: string,
): AgentActionResponse {
  return { requestId: '', ok: false, error: { code, message } };
}

export async function loadPipelineRun(
  executionId: string,
  scope: PipelineRunScope,
  load: PipelineRunSource['load'],
): Promise<{ state: ExecutionState } | { response: AgentActionResponse }> {
  const state = await load(executionId);
  if (!state)
    return {
      response: refused('not_found', `Execution ${executionId} not found.`),
    };
  if (!pipelineRunBelongsTo(state, scope))
    return {
      response: refused(
        'invalid_target',
        `That pipeline execution does not belong to this ${
          scope.executionScope === 'directory' ? 'cowork project' : 'worktree'
        }.`,
      ),
    };
  return { state };
}

function pipelineRunRow(
  summary: PipelineRunSummary,
  state: ExecutionState | null | undefined,
): object {
  const inputRequestCount = state
    ? (state.pending_pauses ?? []).filter((checkpoint) => checkpoint.request)
        .length
    : null;
  return {
    id: summary.id,
    pipelineId: summary.pipeline_id,
    name: summary.pipeline_name,
    description: state ? (state.pipeline_snapshot.description ?? '') : null,
    status: summary.status,
    startedAt: summary.started_at,
    completedAt: summary.completed_at ?? null,
    projectId: summary.project_id ?? null,
    worktreeId: summary.worktree_id ?? null,
    eventName: summary.event_name ?? null,
    hasReport: summary.has_report === true,
    hasPlan: summary.has_plan === true,
    planModified: summary.plan_modified === true,
    inputRequested: inputRequestCount === null ? null : inputRequestCount > 0,
    inputRequestCount,
  };
}

export function pipelineRunDetails(state: ExecutionState): AgentJson {
  const pendingPauses = (state.pending_pauses ?? []).map((checkpoint) => ({
    checkpointId: checkpoint.id,
    kind: checkpoint.kind,
    jobId: checkpoint.job_id,
    logicalJobId: checkpoint.logical_job_id,
    stepId: checkpoint.step_id,
    request: checkpoint.request ?? null,
  }));
  const inputRequests = pendingPauses.filter(
    (checkpoint) => checkpoint.request !== null,
  );
  return toAgentJson({
    id: state.id,
    pipelineId: state.pipeline_id,
    name: state.pipeline_snapshot.name,
    description: state.pipeline_snapshot.description ?? '',
    status: state.status,
    startedAt: state.started_at,
    completedAt: state.completed_at ?? null,
    cwd: state.cwd,
    projectId: state.project_id ?? null,
    worktreeId: state.worktree_id ?? null,
    eventName: state.event_name ?? null,
    inputs: state.inputs,
    planId: state.planId ?? null,
    planPath: getExecutionPlanPath(state),
    planModified: state.plan_hash_before !== state.plan_hash_after,
    reportOutputs: state.report_outputs ?? null,
    error: state.error ?? null,
    inputRequested: inputRequests.length > 0,
    inputRequests,
    pendingPauses,
    resumableStatusReasons: (state.status_reasons ?? [])
      .filter((reason) => reason.kind !== 'input_required')
      .map((reason) => ({
        id: reason.id,
        kind: reason.kind,
        code: reason.code,
        provider: reason.provider ?? null,
        resetsAt: reason.resets_at ?? null,
        jobId: reason.source.job_id,
        stepId: reason.source.step_id,
      })),
    jobs: Object.entries(state.jobs).map(([jobId, job]) => ({
      id: jobId,
      name: state.pipeline_snapshot.jobs[jobId]?.name ?? jobId,
      status: job.status,
      conclusion: job.conclusion ?? null,
      outcome: job.outcome ?? null,
      startedAt: job.started_at ?? null,
      completedAt: job.completed_at ?? null,
      retryCount: job.retry_count ?? 0,
      stepCount: Object.keys(job.steps).length,
      steps: Object.entries(job.steps).map(([stepId, step]) => ({
        id: stepId,
        status: step.status,
        conclusion: step.conclusion ?? null,
        outcome: step.outcome ?? null,
        startedAt: step.started_at ?? null,
        completedAt: step.completed_at ?? null,
        exitCode: step.exit_code ?? null,
        error: step.error ?? null,
        logFile: step.log_file ?? null,
      })),
    })),
  });
}

function truncatedArtifact(
  artifact: ExecutionArtifactContent | null,
  maxChars: number | undefined,
): AgentJson {
  if (!artifact) return null;
  const { filePath, content } = artifact;
  const limit = clampLimit(
    maxChars,
    CONTENT_DEFAULT_MAX_CHARS,
    CONTENT_MAX_CHARS,
  );
  return {
    filePath,
    content: content.length > limit ? content.slice(0, limit) : content,
    truncated: content.length > limit,
    originalLength: content.length,
  };
}

export async function listPipelineRuns(
  action: PipelineRunAction<
    'pipeline.execution_list' | 'pipeline.execution_list_for_worktree'
  >,
  scope: PipelineRunScope,
  source: Pick<PipelineRunSource, 'list' | 'load'>,
  reportUnexpectedError: (error: unknown) => void,
): Promise<AgentActionResponse> {
  const filtered = (await source.list()).filter(
    (summary) =>
      pipelineRunBelongsTo(summary, scope) &&
      (!action.pipelineId || summary.pipeline_id === action.pipelineId) &&
      (!action.status || summary.status === action.status) &&
      fuzzyMatch(action.query, [
        summary.pipeline_id,
        summary.pipeline_name,
        summary.id,
      ]),
  );
  const limit = clampLimit(action.limit, LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT);
  const selected = filtered.slice(0, limit);
  const states = await Promise.all(
    selected.map((summary) =>
      source.load(summary.id).catch((error: unknown) => {
        if (
          error instanceof CanopyOperationError &&
          error.payload.kind === 'cancelled'
        )
          throw error;
        reportUnexpectedError(error);
        return null;
      }),
    ),
  );
  return {
    requestId: '',
    ok: true,
    result: toAgentJson({
      scope: {
        projectId: scope.projectId,
        ...(scope.executionScope === 'directory'
          ? { cwd: scope.cwd }
          : { worktreeId: scope.worktreeId }),
      },
      filters: {
        query: action.query ?? '',
        pipelineId: action.pipelineId ?? null,
        status: action.status ?? null,
        limit,
      },
      totalMatches: filtered.length,
      returned: selected.length,
      executions: selected.map((summary, index) =>
        pipelineRunRow(summary, states[index]),
      ),
    }),
  };
}

export async function getPipelineRun(
  action: PipelineRunAction<'pipeline.execution_get'>,
  scope: PipelineRunScope,
  source: Pick<PipelineRunSource, 'load' | 'readArtifact'>,
): Promise<AgentActionResponse> {
  const loaded = await loadPipelineRun(action.executionId, scope, source.load);
  if ('response' in loaded) return loaded.response;
  const { state } = loaded;
  const [report, plan] = await Promise.all([
    action.includeReport ? source.readArtifact(state, 'report') : null,
    action.includePlan ? source.readArtifact(state, 'plan') : null,
  ]);
  return {
    requestId: '',
    ok: true,
    result: {
      execution: pipelineRunDetails(state),
      ...(action.includeReport && {
        report: truncatedArtifact(report, action.maxChars),
      }),
      ...(action.includePlan && {
        plan: truncatedArtifact(plan, action.maxChars),
      }),
    },
  };
}
