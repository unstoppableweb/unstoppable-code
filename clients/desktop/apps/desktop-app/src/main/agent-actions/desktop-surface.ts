import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  agentActionToolResult,
  createAgentActionSurface,
  type AgentActionCall,
  type AgentActionHostCapabilities,
  type AgentActionSurface,
  type AgentActionToolKey,
} from '@canopy/agent-actions';
import type {
  CanopyInjectedToolContext,
  CanopyInjectedToolRuntime,
  CanopyInjectedToolTextResult,
} from '../canopy-tools/core';
import { AGENT_ACTION_BRAND } from '../canopy-tools/definitions';
import { desktopCapabilities } from './desktop-capabilities';
import { resolveDesktopTurnKey } from './desktop-environment-port';
import {
  desktopAgentActionFamilies,
  desktopAgentActionPorts,
} from './desktop-host';
import { DESKTOP_AGENT_ACTOR_KEY } from './desktop-limits-port';
import {
  desktopBotAccessAllowed,
  offersBotActions,
} from './desktop-project-bot-port';
import { desktopWatcherPort } from './desktop-watcher-port';

export function desktopAgentActionCapabilities(
  runtime: CanopyInjectedToolRuntime,
): AgentActionHostCapabilities {
  const allowedActionTypes = runtime.worktreeActionRuntime?.allowedActionTypes;
  return desktopCapabilities({
    executionScope: runtime.worktreeActionRuntime?.executionScope ?? 'worktree',
    ...(allowedActionTypes ? { allowedActionTypes } : {}),
  });
}

export async function desktopSearchCapabilities(
  runtime: CanopyInjectedToolRuntime,
  call: AgentActionCall<CanopyInjectedToolRuntime>,
): Promise<AgentActionHostCapabilities> {
  const capabilities = desktopAgentActionCapabilities(runtime);
  if (
    !offersBotActions(capabilities.actionTypes) ||
    (await desktopBotAccessAllowed(call))
  )
    return capabilities;
  return {
    ...capabilities,
    actionTypes: capabilities.actionTypes.filter(
      (type) => !offersBotActions([type]),
    ),
  };
}

export function createDesktopAgentActionSurface(
  runtime: CanopyInjectedToolRuntime,
  options: { capabilities?: AgentActionHostCapabilities } = {},
): AgentActionSurface<CanopyInjectedToolRuntime> {
  const capabilities =
    options.capabilities ?? desktopAgentActionCapabilities(runtime);
  const ports = desktopAgentActionPorts();
  return createAgentActionSurface({
    brand: AGENT_ACTION_BRAND,
    capabilities,
    families: desktopAgentActionFamilies(capabilities, ports),
    watchers: desktopWatcherPort,
    split: ports.split,
  });
}

const SPLIT_TOOL_KEYS: ReadonlySet<AgentActionToolKey> =
  new Set<AgentActionToolKey>(['start_forked_agent', 'start_branched_agent']);

const LIMITED_ACTION_TYPES: ReadonlySet<string> = new Set([
  'installed_items.set_status',
  'installed_items.uninstall',
  'experiments.set_enabled',
  'inventory_sync.set_enabled',
]);

const TURN_UNAVAILABLE_MESSAGE =
  'The running turn could not be identified, so nothing was changed. Retry the same call.';

function isLimitedAction(key: AgentActionToolKey, rawArgs: unknown): boolean {
  if (key !== 'dispatch_action') return false;
  if (typeof rawArgs !== 'object' || rawArgs === null) return false;
  const action = 'action' in rawArgs ? rawArgs.action : undefined;
  return (
    typeof action === 'object' &&
    action !== null &&
    'type' in action &&
    typeof action.type === 'string' &&
    LIMITED_ACTION_TYPES.has(action.type)
  );
}

export async function desktopAgentActionCall(
  key: AgentActionToolKey,
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<AgentActionCall<CanopyInjectedToolRuntime>> {
  const action =
    key === 'dispatch_action' &&
    typeof rawArgs === 'object' &&
    rawArgs !== null &&
    'action' in rawArgs
      ? rawArgs.action
      : null;
  const advisorScopedWrite =
    typeof action === 'object' &&
    action !== null &&
    'type' in action &&
    ((typeof action.type === 'string' &&
      action.type.startsWith('settings.ai_gateway.')) ||
      action.type === 'experiments.set_enabled' ||
      action.type === 'inventory_sync.set_enabled' ||
      action.type === 'pipeline.run' ||
      action.type === 'shared_artifact.publish' ||
      action.type === 'slack.send_message' ||
      (typeof action.type === 'string' &&
        action.type.startsWith('installed_items.')));
  const scoped =
    runtime.worktreeActionRuntime ??
    (advisorScopedWrite ? runtime.worktreeWatcherRuntime : undefined);
  const call: AgentActionCall<CanopyInjectedToolRuntime> = {
    host: runtime,
    toolUseId: context?.toolUseId,
    ...(context?.toolUseIdStable ? { toolUseIdStable: true } : {}),
    signal: context?.signal,
    actorKey: DESKTOP_AGENT_ACTOR_KEY,
    reportUnexpectedError: (error) => {
      reportMainAppError(error, { source: 'agent_action' });
    },
    ...(scoped
      ? {
          scope: {
            workspaceId: scoped.projectId,
            worktreeId: scoped.worktreeId,
            chatId: scoped.chatId,
          },
        }
      : {}),
  };
  const keyedByCall =
    typeof action === 'object' &&
    action !== null &&
    'type' in action &&
    (action.type === 'pipeline.run' ||
      action.type === 'pipeline.execution_cancel' ||
      action.type === 'pipeline.execution_resume' ||
      action.type === 'hook.pause' ||
      action.type === 'hook.resume' ||
      action.type === 'worktree.run_script' ||
      action.type === 'pull_request.review.publish' ||
      action.type === 'shared_artifact.republish' ||
      action.type === 'shared_artifact.publish' ||
      action.type === 'shared_run.comment.create' ||
      action.type === 'shared_run.comment.reply' ||
      action.type === 'shared_run.comment.update' ||
      action.type === 'slack.send_message');
  const stopsCallingTurn =
    (runtime.worktreeActionRuntime !== undefined ||
      runtime.authorizeForcedMcpRemoval !== undefined) &&
    typeof action === 'object' &&
    action !== null &&
    'type' in action &&
    action.type === 'installed_items.force_mcp_removal';
  const keyed = keyedByTurn(key, rawArgs) || keyedByCall;
  if (!keyed && !stopsCallingTurn) return call;
  const turnKey = await (keyed
    ? resolveDesktopTurnKey(call)
    : resolveDesktopTurnKey(call).catch(() => undefined));
  return turnKey ? { ...call, turnKey } : call;
}

function keyedByTurn(key: AgentActionToolKey, rawArgs: unknown): boolean {
  return isLimitedAction(key, rawArgs) || SPLIT_TOOL_KEYS.has(key);
}

export async function executeDesktopAgentActionTool(
  key: AgentActionToolKey,
  rawArgs: unknown,
  runtime: CanopyInjectedToolRuntime,
  context?: CanopyInjectedToolContext,
): Promise<CanopyInjectedToolTextResult> {
  const call = await desktopAgentActionCall(key, rawArgs, runtime, context);
  if (keyedByTurn(key, rawArgs) && !call.turnKey) {
    return agentActionToolResult({
      requestId: call.toolUseId ?? '',
      ok: false,
      error: {
        code: 'surface_unavailable',
        message: TURN_UNAVAILABLE_MESSAGE,
        retryable: true,
      },
    });
  }
  const capabilities =
    key === 'search_actions'
      ? await desktopSearchCapabilities(runtime, call)
      : undefined;
  return createDesktopAgentActionSurface(
    runtime,
    capabilities ? { capabilities } : {},
  ).execute(key, rawArgs, call);
}
