export type BackgroundProcessKind = 'agent' | 'bash' | 'task' | 'workflow';

export interface BackgroundDelegationCounts {
  live: number;
  queued: number;
}

export interface BackgroundTaskKind {
  taskType?: string;
}

const CLOSE_BLOCKING_TASK_TYPES = new Set([
  'local_agent',
  'local_workflow',
  'remote_agent',
  'in_process_teammate',
]);
const NON_BLOCKING_TASK_TYPES = new Set(['local_bash', 'mcp_task']);

export function isCloseBlockingTaskType(taskType: string | undefined): boolean {
  if (taskType === undefined) return false;
  return (
    CLOSE_BLOCKING_TASK_TYPES.has(taskType) ||
    !NON_BLOCKING_TASK_TYPES.has(taskType)
  );
}

function hasDelegationWork(
  delegations: BackgroundDelegationCounts | undefined,
): boolean {
  return (delegations?.live ?? 0) + (delegations?.queued ?? 0) > 0;
}

export function hasBackgroundWork(
  delegations: BackgroundDelegationCounts | undefined,
  liveTasks: readonly BackgroundTaskKind[],
): boolean {
  return hasDelegationWork(delegations) || liveTasks.length > 0;
}

export function summaryTurnActive(
  sessionActive: boolean,
  phase: 'foreground' | 'background' | 'idle' | undefined,
): boolean {
  return phase === 'foreground' || (sessionActive && phase !== 'background');
}

export function backgroundTaskCount(
  delegations: BackgroundDelegationCounts | undefined,
  liveTasks: readonly BackgroundTaskKind[],
): number {
  return (
    (delegations?.live ?? 0) + (delegations?.queued ?? 0) + liveTasks.length
  );
}

export function blocksClose(
  delegations: BackgroundDelegationCounts | undefined,
  liveTasks: readonly BackgroundTaskKind[],
): boolean {
  return (
    hasDelegationWork(delegations) ||
    liveTasks.some((task) => isCloseBlockingTaskType(task.taskType))
  );
}

const TASK_TYPE_KINDS: ReadonlyMap<string, BackgroundProcessKind> = new Map([
  ['local_agent', 'agent'],
  ['remote_agent', 'agent'],
  ['in_process_teammate', 'agent'],
  ['local_workflow', 'workflow'],
  ['local_bash', 'bash'],
  ['monitor_ws', 'bash'],
  ['monitor_mcp', 'bash'],
  ['mcp_task', 'task'],
]);

export function backgroundProcessKindForTaskType(
  taskType: string | undefined,
): BackgroundProcessKind | undefined {
  return taskType === undefined ? undefined : TASK_TYPE_KINDS.get(taskType);
}

const TOOL_KINDS: ReadonlyMap<string, BackgroundProcessKind> = new Map([
  ['Bash', 'bash'],
  ['PowerShell', 'bash'],
  ['Monitor', 'bash'],
  ['Task', 'task'],
  ['Workflow', 'workflow'],
]);

export function backgroundProcessKindForTool(
  toolName: string,
): BackgroundProcessKind {
  return TOOL_KINDS.get(toolName) ?? 'agent';
}

export function isAsyncAgentLaunchText(text: string): boolean {
  return /Async agent launched/i.test(text);
}
