const AMBIENT_TURN_TOOLS = {
  search_actions: 'SearchActions',
  dispatch_action: 'DispatchAction',
  get_github_pull_request_status: 'GetGitHubPullRequestStatus',
} as const;

export const AMBIENT_TURN_TOOL_KEYS: ReadonlySet<string> = new Set(
  Object.keys(AMBIENT_TURN_TOOLS),
);

export const AMBIENT_TURN_ACTION_TYPES: ReadonlySet<string> = new Set([
  'slack_thread.read',
  'slack_thread.open_file',
  'projects.list',
  'projects.list_tasks',
]);

const AMBIENT_TURN_CLAUDE_TOOLS: ReadonlySet<string> = new Set(['ToolSearch']);

export const AMBIENT_TURN_TOOL_REFUSAL =
  "Not available while answering someone else's Slack message. This turn can only read the Slack thread, GitHub status, and project and task names.";

export const AMBIENT_TURN_APPROVAL_DENIAL =
  "Denied: this turn answers someone else's Slack message, so nothing that needs an approval runs and the owner isn't asked.";

export function isAmbientTurnActionAllowed(type: string): boolean {
  return AMBIENT_TURN_ACTION_TYPES.has(type);
}

export function isAmbientTurnClaudeToolAllowed(
  toolName: string,
  botToolPrefix: string,
): boolean {
  return (
    AMBIENT_TURN_CLAUDE_TOOLS.has(toolName) ||
    Object.values(AMBIENT_TURN_TOOLS).some(
      (name) => toolName === `${botToolPrefix}${name}`,
    )
  );
}

function dispatchedActionType(rawArgs: unknown): string | null {
  if (typeof rawArgs !== 'object' || rawArgs === null) return null;
  const action: unknown = Reflect.get(rawArgs, 'action');
  if (typeof action !== 'object' || action === null) return null;
  const type: unknown = Reflect.get(action, 'type');
  return typeof type === 'string' ? type : null;
}

function dispatchRefusal(rawArgs: unknown): string | null {
  const type = dispatchedActionType(rawArgs);
  return type !== null && isAmbientTurnActionAllowed(type)
    ? null
    : AMBIENT_TURN_TOOL_REFUSAL;
}

export function ambientToolRefusal(
  key: string,
  rawArgs: unknown,
): string | null {
  if (!AMBIENT_TURN_TOOL_KEYS.has(key)) return AMBIENT_TURN_TOOL_REFUSAL;
  return key === 'dispatch_action' ? dispatchRefusal(rawArgs) : null;
}

export function ambientClaudeToolRefusal(
  toolName: string,
  toolInput: unknown,
  botToolPrefix: string,
): string | null {
  if (!isAmbientTurnClaudeToolAllowed(toolName, botToolPrefix))
    return AMBIENT_TURN_TOOL_REFUSAL;
  return toolName === `${botToolPrefix}${AMBIENT_TURN_TOOLS.dispatch_action}`
    ? dispatchRefusal(toolInput)
    : null;
}
