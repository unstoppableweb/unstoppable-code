import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  agentActionToolResult,
  createAgentActionSurface,
  type AgentActionBrand,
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
  type DesktopAgentActionPorts,
} from './desktop-host';
import { DESKTOP_AGENT_ACTOR_KEY } from './desktop-limits-port';
import {
  desktopBotAccessAllowed,
  offersBotActions,
} from './desktop-project-bot-port';
import { desktopWatcherPort } from './desktop-watcher-port';

/** Capabilities of the chat a runtime belongs to. */
export function desktopAgentActionCapabilities(
  runtime: CanopyInjectedToolRuntime,
): AgentActionHostCapabilities {
  const allowedActionTypes = runtime.worktreeActionRuntime?.allowedActionTypes;
  return desktopCapabilities({
    executionScope: runtime.worktreeActionRuntime?.executionScope ?? 'worktree',
    ...(allowedActionTypes ? { allowedActionTypes } : {}),
  });
}

/**
 * The capabilities SearchActions searches for one call: bot actions only
 * while the calling chat's bot access is on. Dispatch keeps them, and the bot
 * service rechecks access and refuses with its own error.
 */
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
  options: {
    brand?: AgentActionBrand;
    ports?: DesktopAgentActionPorts;
    capabilities?: AgentActionHostCapabilities;
  } = {},
): AgentActionSurface<CanopyInjectedToolRuntime> {
  const capabilities =
    options.capabilities ?? desktopAgentActionCapabilities(runtime);
  const ports = options.ports ?? desktopAgentActionPorts();
  return createAgentActionSurface({
    brand: options.brand ?? AGENT_ACTION_BRAND,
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

/** The trusted identity of one desktop tool call. */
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
  // App Advisor has no action runtime; its chat keys these writes' replays.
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
  // A run, a cloud run's cancel or resume (CAN-6354), a worktree chat's hook
  // pause or script run (CAN-5830), a review posted as the GitHub App
  // (CAN-6989), and a shared run comment write (CAN-4169) replay by tool
  // call. For a worktree chat, the router passes each of them the provider's tool_use id rather
  // than the per-connection request id; the turn, when known, also keeps a
  // later turn's call apart. Neither is ever required.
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
      action.type === 'shared_run.comment.update');
  // A worktree chat asks for it in its own session, whose Deny and stop
  // ends the calling turn: the call names that turn.
  const stopsCallingTurn =
    runtime.worktreeActionRuntime !== undefined &&
    typeof action === 'object' &&
    action !== null &&
    'type' in action &&
    action.type === 'installed_items.force_mcp_removal';
  const keyed = keyedByTurn(key, rawArgs) || keyedByCall;
  if (!keyed && !stopsCallingTurn) return call;
  // Only Deny and stop needs this turn: a failed lookup never refuses it.
  const turnKey = await (keyed
    ? resolveDesktopTurnKey(call)
    : resolveDesktopTurnKey(call).catch(() => undefined));
  return turnKey ? { ...call, turnKey } : call;
}

/** Writes key their replays and limits by the turn; reads need no turn. */
function keyedByTurn(key: AgentActionToolKey, rawArgs: unknown): boolean {
  return isLimitedAction(key, rawArgs) || SPLIT_TOOL_KEYS.has(key);
}

/** Runs one agent action tool for a desktop chat runtime. */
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
