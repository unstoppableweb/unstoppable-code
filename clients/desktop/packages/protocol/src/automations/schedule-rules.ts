export interface AutomationRunPhase {
  readonly status: string;
  readonly result?:
    | { readonly pipelineExecutionId?: string | undefined }
    | undefined;
}

export function automationRunAwaitsWorkflow(run: AutomationRunPhase): boolean {
  return (
    run.status === 'running' && run.result?.pipelineExecutionId !== undefined
  );
}

export function automationRunHoldsActivity(run: AutomationRunPhase): boolean {
  return run.status === 'running' && !automationRunAwaitsWorkflow(run);
}

export function isUsageResumeCheck(action: {
  readonly type?: unknown;
  readonly resumeWhen?: unknown;
}): boolean {
  return (
    action.type === 'worktree_session_prompt' &&
    action.resumeWhen === 'provider_usage_clear'
  );
}

export const USAGE_RESUME_NOT_PENDING = 'This resume is no longer pending.';

export interface UsageWaitActivity {
  readonly enabled: boolean;
  readonly nextRunAt?: string | undefined;
  readonly usageLimitWait?: { readonly scheduledFor: string } | undefined;
}

export function usageWaitIsCurrent(activity: UsageWaitActivity): boolean {
  const wait = activity.usageLimitWait;
  return (
    wait !== undefined &&
    activity.enabled &&
    wait.scheduledFor === activity.nextRunAt
  );
}

export const DAEMON_SCHEDULE_UNSUPPORTED_REASONS = [
  'not_timed',
  'not_local',
  'not_user_workflow',
  'shared',
  'project_target',
  'bot',
  'if_command',
  'organization',
  'provenance',
  'agent',
  'trigger',
  'scope',
  'assets',
  'install_holder',
  'model_steps',
  'host_steps',
  'tool_steps',
  'child_workflow',
  'node_runtime',
  'bundled_action',
  'unreadable',
] as const;
export type DaemonScheduleUnsupportedReason =
  (typeof DAEMON_SCHEDULE_UNSUPPORTED_REASONS)[number];
