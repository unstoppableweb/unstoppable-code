export const AGENT_TASK_KINDS = ['subagent', 'background_shell'] as const;
export type AgentTaskKind = (typeof AGENT_TASK_KINDS)[number];

export const AGENT_TASK_STATUSES = [
  'pending',
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'lost',
] as const;
export type AgentTaskStatus = (typeof AGENT_TASK_STATUSES)[number];

export const AGENT_TASK_HARNESSES = [
  'CLAUDE_CODE',
  'CODEX',
  'TOOL_LOOP',
] as const;
export type AgentTaskHarness = (typeof AGENT_TASK_HARNESSES)[number];

export const AGENT_TASK_STOP_REASONS = [
  'user',
  'parent',
  'inactivity',
  'budget',
  'session_ended',
] as const;
export type AgentTaskStopReason = (typeof AGENT_TASK_STOP_REASONS)[number];

export const AGENT_TASK_PROMPT_MAX_CHARS = 4000;
export const AGENT_TASK_SUMMARY_MAX_CHARS = 4000;
export const AGENT_TASK_OUTPUT_TAIL_MAX_CHARS = 8000;

export interface AgentTaskNativeIds {
  readonly toolUseId?: string;
  readonly agentId?: string;
  readonly taskId?: string;
  readonly threadId?: string;
  readonly callId?: string;
  readonly shellId?: string;
  readonly rootThreadId?: string;
  readonly agentPath?: string;
  readonly toolName?: string;
}

export const AGENT_TASK_TERMINAL_STATUSES = [
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'lost',
] as const satisfies readonly AgentTaskStatus[];

export function isAgentTaskTerminalStatus(status: AgentTaskStatus): boolean {
  return AGENT_TASK_TERMINAL_STATUSES.some((terminal) => terminal === status);
}

export function agentTaskSourceKey(
  turnSourceKey: string,
  taskId: string,
): string {
  return `${turnSourceKey}:task:${taskId}`;
}

export const AGENT_TASK_MAX_DEPTH = 8;

export const AGENT_TASK_MAX_CONCURRENT_BACKGROUND = 16;

export const AGENT_CONVERSATION_TASKS_CAPABILITY = 'agent_tasks' as const;
