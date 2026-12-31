const CLAUDE_AGENT_ID_PATTERN = /agentId:\s*([A-Za-z0-9._-]+)/i;
const PENDING_TASK_OUTPUT_PATTERN =
  /retrieval_status\W*(?:not_ready|timeout)\b/i;

export function claudeLaunchedAgentId(output: string): string | undefined {
  return CLAUDE_AGENT_ID_PATTERN.exec(output)?.[1];
}

export function isPendingTaskOutput(output: string): boolean {
  return PENDING_TASK_OUTPUT_PATTERN.test(output);
}
