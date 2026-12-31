/**
 * Structural mirror of the desktop `WorkflowRunState` (an Agent SDK workflow
 * run's progress), with only the fields the run card reads. Declared here so
 * this package stays free of `@canopy/desktop-shared`; the desktop's typed
 * run-state is assignable to it.
 */
export interface WorkflowRunCardPhase {
  readonly title: string;
  readonly detail?: string;
}

export interface WorkflowRunCardAgent {
  readonly label: string;
  readonly phaseIndex: number;
  readonly phaseTitle: string;
  readonly agentId: string;
  readonly agentType: string;
  readonly model?: string;
  /** Free-form SDK state, e.g. 'queued' | 'running' | 'done' | 'error'. */
  readonly state: string;
  readonly lastToolName?: string;
  readonly lastToolSummary?: string;
  readonly promptPreview?: string;
  readonly resultPreview?: string;
  readonly tokens?: number;
  readonly toolCalls?: number;
  readonly durationMs?: number;
}

export interface WorkflowRunCardState {
  readonly status: string;
  readonly durationMs?: number;
  readonly agentCount?: number;
  readonly totalTokens?: number;
  readonly totalToolCalls?: number;
  readonly phases: readonly WorkflowRunCardPhase[];
  readonly agents: readonly WorkflowRunCardAgent[];
  readonly result?: string;
}

const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'canceled',
  'stopped',
]);

export function isTerminalWorkflowRunStatus(
  status: string | undefined,
): boolean {
  return status ? TERMINAL_STATUSES.has(status.toLowerCase()) : false;
}
