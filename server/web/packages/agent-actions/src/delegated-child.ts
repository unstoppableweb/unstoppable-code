import { MEMORY_READ_ACTION_TYPES } from './families/memory';
import { agentActionToolResult } from './action-support';
import { CHAT_CONTROL_ACTION_TYPES } from './families/chat-control/actions';
import { PIPELINES_ACTION_TYPES } from './families/pipelines/actions';
import {
  PROJECT_DISCOVERY_TYPES,
  PROJECT_READ_TYPES,
  PROJECT_WRITE_TYPES,
} from './families/projects/actions';
import { PULL_REQUEST_ACTION_TYPES } from './families/pull-request/actions';
import { PULL_REQUEST_REVIEW_ACTION_TYPES } from './families/pull-request-review/actions';
import { SHARED_ARTIFACT_ACTION_TYPES } from './families/shared-artifacts/actions';
import { TRANSCRIPT_READ_ACTION_TYPES } from './families/transcript-read/actions';
import type { AgentActionHostCapabilities } from './surface/capabilities';
import type { AgentActionSurface } from './surface/engine';
import type { AgentActionToolKey } from './tool-keys';
import type { AgentActionToolResult } from './tools/definition';

export type AgentActionEffect =
  | 'read'
  | 'write'
  | 'external'
  | 'nesting'
  | 'steering';

const ACTION_EFFECTS: ReadonlyMap<string, AgentActionEffect> = new Map<
  string,
  AgentActionEffect
>([
  ['workspace.get', 'read'],
  ['worktree.list', 'read'],
  ['chat.list', 'read'],
  ['chat.get', 'read'],
  ['models.list', 'read'],
  ...MEMORY_READ_ACTION_TYPES.map((type) => [type, 'read'] as const),
  ['memory.save', 'write'],
  ...TRANSCRIPT_READ_ACTION_TYPES.map((type) => [type, 'read'] as const),
  ...PROJECT_DISCOVERY_TYPES.map((type) => [type, 'read'] as const),
  ...PROJECT_READ_TYPES.map((type) => [type, 'read'] as const),
  ['pipeline.execution_list', 'read'],
  ['pipeline.execution_get', 'read'],
  ['settings.open', 'read'],
  ['settings.ai_gateway.get', 'read'],
  ...PULL_REQUEST_ACTION_TYPES.map((type) => [type, 'write'] as const),
  ['chat.create', 'external'],
  ['chat.send_message', 'external'],
  ...PROJECT_WRITE_TYPES.map((type) => [type, 'external'] as const),
  ...CHAT_CONTROL_ACTION_TYPES.map((type) => [type, 'external'] as const),
  ...PIPELINES_ACTION_TYPES.map((type) => [type, 'external'] as const),
  ['pipeline.execution_cancel', 'external'],
  ...PULL_REQUEST_REVIEW_ACTION_TYPES.map(
    (type) => [type, 'external'] as const,
  ),
  ...SHARED_ARTIFACT_ACTION_TYPES.map((type) => [type, 'external'] as const),
  ['pipeline.execution_resume', 'external'],
  ['settings.ai_gateway.connect', 'external'],
  ['settings.ai_gateway.update', 'external'],
]);

const TOOL_EFFECTS: Readonly<
  Record<AgentActionToolKey, AgentActionEffect | 'per_action'>
> = {
  search_actions: 'read',
  dispatch_action: 'per_action',
  search_watchers: 'read',
  setup_watchers: 'external',
  delete_watchers: 'write',
  start_forked_agent: 'external',
  start_branched_agent: 'external',
  get_github_pull_request_status: 'read',
  schedule_wakeup: 'external',
  save_memory: 'write',
  search_memory: 'read',
  read_memory: 'read',
  search_chats: 'read',
  read_chat_excerpt: 'read',
  search_ledger_entries: 'read',
  add_ledger_entry: 'write',
  update_ledger_entry: 'write',
  delegate_task: 'nesting',
  get_delegate_output: 'nesting',
  inspect_delegate: 'nesting',
  list_delegates: 'nesting',
  stop_delegate: 'nesting',
  message_delegate: 'nesting',
  request_steering: 'steering',
};

export function agentActionEffect(type: string): AgentActionEffect | undefined {
  return ACTION_EFFECTS.get(type);
}

export function agentActionCallEffect(
  key: AgentActionToolKey,
  args: unknown,
): AgentActionEffect | undefined {
  const effect = TOOL_EFFECTS[key];
  if (effect !== 'per_action') return effect;
  const action =
    typeof args === 'object' && args !== null && 'action' in args
      ? args.action
      : undefined;
  const type =
    typeof action === 'object' && action !== null && 'type' in action
      ? action.type
      : undefined;
  return typeof type === 'string' ? agentActionEffect(type) : undefined;
}

export interface DelegatedChildGrant {
  readonly writeGrant: 'read_only' | 'full';
  readonly nestedAllowed: boolean;
}

export const NARROWEST_DELEGATED_CHILD_GRANT: DelegatedChildGrant =
  Object.freeze({ writeGrant: 'read_only', nestedAllowed: false });

export function delegatedChildAllows(
  effect: AgentActionEffect | undefined,
  grant: DelegatedChildGrant,
): boolean {
  switch (effect) {
    case 'read':
    case 'steering':
      return true;
    case 'write':
      return grant.writeGrant === 'full';
    case 'nesting':
      return grant.nestedAllowed;
    case 'external':
    case undefined:
      return false;
  }
}

const DELEGATE_REFUSAL_MESSAGE =
  'This action isn’t available to delegates. Nothing was read or changed. Report what you need in your result.';

function policyBlocked(toolUseId: string | undefined): AgentActionToolResult {
  return agentActionToolResult({
    requestId: toolUseId ?? '',
    ok: false,
    error: {
      code: 'policy_blocked',
      message: DELEGATE_REFUSAL_MESSAGE,
      retryable: false,
    },
  });
}

export function delegatedChildCapabilities(
  capabilities: AgentActionHostCapabilities,
  grant: DelegatedChildGrant,
): AgentActionHostCapabilities {
  return {
    ...capabilities,
    actionTypes: capabilities.actionTypes.filter((type) =>
      delegatedChildAllows(agentActionEffect(type), grant),
    ),
    searchHiddenActionTypes: (
      capabilities.searchHiddenActionTypes ?? []
    ).filter((type) => delegatedChildAllows(agentActionEffect(type), grant)),
    split: { forked: false, branched: false },
  };
}

export function restrictAgentActionSurfaceForDelegatedChild<H>(
  surface: AgentActionSurface<H>,
  grant: DelegatedChildGrant,
): AgentActionSurface<H> {
  return {
    toolDefinitions: () =>
      surface.toolDefinitions().filter((definition) => {
        const effect = TOOL_EFFECTS[definition.key];
        return effect === 'per_action' || delegatedChildAllows(effect, grant);
      }),
    execute: (key, rawArgs, call) =>
      delegatedChildAllows(agentActionCallEffect(key, rawArgs), grant)
        ? surface.execute(key, rawArgs, call)
        : Promise.resolve(policyBlocked(call.toolUseId)),
  };
}
