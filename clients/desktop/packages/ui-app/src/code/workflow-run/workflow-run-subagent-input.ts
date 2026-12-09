/**
 * A chat's launched workflow run as a Subagents tree input, shared by the
 * desktop and web Remote Control. The run state is the host's projection:
 * the desktop's own read, or the `workflowRuns` reply by the chat's ids.
 */
import type {
  WorkflowAgentInputState,
  WorkflowRunSubagentInput,
} from '@canopy/agent-transcript';

export const WORKFLOW_RUN_RECENT_ACTIVITY_MS = 30 * 60_000;

export type WorkflowRunInputStatus = WorkflowRunSubagentInput['status'];

/** One agent of a run, as the host's run projection reports it. */
export interface WorkflowRunAgentStateInput {
  readonly agentId: string;
  readonly label: string;
  readonly phaseTitle?: string;
  readonly state: string;
  readonly model?: string;
  readonly promptPreview?: string;
  readonly startedAt?: number;
  readonly settledAt?: number;
  readonly tokens?: number;
  readonly toolCalls?: number;
  readonly durationMs?: number;
  readonly error?: string;
}

/** A run as the host's run projection reports it. */
export interface WorkflowRunStateInput {
  readonly status: string;
  readonly workflowName?: string;
  readonly durationMs?: number;
  readonly startedAt?: number;
  readonly lastActivityAt?: number;
  readonly phases: readonly { readonly title: string }[];
  readonly agents: readonly WorkflowRunAgentStateInput[];
}

/** A background process that may be running a launched run. */
export interface WorkflowRunProcessInput {
  readonly status: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly outputTaskId?: string;
  readonly toolUseId?: string;
}

/** Terminal mapping of a run-state status string, or null when not terminal. */
export function terminalWorkflowRunStatus(
  status: string | undefined,
): Exclude<WorkflowRunInputStatus, 'running'> | null {
  switch (status?.trim().toLowerCase()) {
    case 'completed':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'stopped':
    case 'killed':
      return 'interrupted';
    default:
      return null;
  }
}

/** Whether a matching background process for this run is queued or running. */
export function hasLiveWorkflowProcess(
  processes: readonly WorkflowRunProcessInput[],
  run: {
    readonly runId: string;
    readonly taskId?: string;
    readonly toolUseId?: string;
  },
): boolean {
  return processes.some(
    (process) =>
      (process.status === 'queued' || process.status === 'running') &&
      (process.runId === run.runId ||
        (run.taskId !== undefined &&
          (process.taskId === run.taskId ||
            process.outputTaskId === run.taskId)) ||
        (run.toolUseId !== undefined && process.toolUseId === run.toolUseId)),
  );
}

/** Derive tree status from final run state, host liveness, and recent activity. */
export function workflowRunStatus(
  state: WorkflowRunStateInput | null,
  options: { readonly liveProcess: boolean; readonly now: number },
): WorkflowRunInputStatus {
  const terminalStatus = terminalWorkflowRunStatus(state?.status);
  if (terminalStatus !== null) return terminalStatus;
  if (options.liveProcess) return 'running';
  if (
    state?.lastActivityAt !== undefined &&
    options.now - state.lastActivityAt <= WORKFLOW_RUN_RECENT_ACTIVITY_MS
  ) {
    return 'running';
  }
  return 'interrupted';
}

/** Map the workflow journal's free-form agent state to the tree lifecycle. */
export function workflowAgentInputState(
  state: string,
): WorkflowAgentInputState {
  switch (state.trim().toLowerCase()) {
    case 'queued':
    case 'pending':
    case 'waiting':
      return 'queued';
    case 'running':
    case 'started':
    case 'in_progress':
    case 'inprogress':
    case 'active':
      return 'running';
    case 'done':
    case 'completed':
    case 'complete':
    case 'success':
    case 'succeeded':
      return 'completed';
    case 'error':
    case 'failed':
    case 'failure':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'stopped':
    case 'killed':
    case 'aborted':
      return 'cancelled';
    case 'interrupted':
      return 'interrupted';
    default:
      return 'running';
  }
}

/**
 * Map a host run projection to the portable subagent tree input.
 * `modelLabel` names an agent's model as the caller displays it.
 */
export function workflowRunSubagentInput(
  location: {
    readonly runId: string;
    readonly name: string;
    readonly launchedAt: number;
  },
  state: WorkflowRunStateInput | null,
  status: WorkflowRunInputStatus,
  modelLabel: (model: string) => string,
): WorkflowRunSubagentInput {
  const startedAt = state?.startedAt ?? location.launchedAt;
  const settledAgentTimes =
    status === 'running'
      ? []
      : (state?.agents.flatMap((agent) =>
          agent.settledAt === undefined ? [] : [agent.settledAt],
        ) ?? []);
  // The recorded run duration wins: a run can keep working after its last
  // agent settles. Agent times are the fallback when none was recorded.
  const settledAt =
    status === 'running'
      ? undefined
      : state?.durationMs !== undefined && startedAt !== undefined
        ? startedAt + state.durationMs
        : settledAgentTimes.length > 0
          ? Math.max(...settledAgentTimes)
          : undefined;
  const name = state?.workflowName?.trim() || location.name;

  return {
    runId: location.runId,
    name,
    status,
    startedAt,
    ...(settledAt !== undefined ? { settledAt } : {}),
    phases: state?.phases.map((phase) => ({ title: phase.title })) ?? [],
    agents:
      state?.agents.flatMap((agent) => {
        if (!/^[A-Za-z0-9_-]+$/.test(agent.agentId)) return [];
        return [
          {
            agentId: agent.agentId,
            label: agent.label,
            ...(agent.phaseTitle ? { phaseTitle: agent.phaseTitle } : {}),
            state: workflowAgentInputState(agent.state),
            ...(agent.model ? { modelLabel: modelLabel(agent.model) } : {}),
            ...(agent.promptPreview !== undefined
              ? { prompt: agent.promptPreview }
              : {}),
            ...(agent.startedAt !== undefined
              ? { startedAt: agent.startedAt }
              : {}),
            ...(agent.settledAt !== undefined
              ? { settledAt: agent.settledAt }
              : {}),
            ...(agent.tokens !== undefined ? { tokens: agent.tokens } : {}),
            ...(agent.toolCalls !== undefined
              ? { toolCalls: agent.toolCalls }
              : {}),
            ...(agent.durationMs !== undefined
              ? { durationMs: agent.durationMs }
              : {}),
            ...(agent.error !== undefined ? { errorMessage: agent.error } : {}),
          },
        ];
      }) ?? [],
  };
}
