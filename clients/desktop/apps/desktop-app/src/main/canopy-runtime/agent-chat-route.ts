import {
  isAgentModel,
  isBaseModelSelectableForAgent,
  requireProviderForModel,
  type ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { usesPersonalTurnHost } from '@canopy/core-runtime/node/agent/tools-on-turns';
import { isSelectableAgentOverrideModel } from '@canopy/execution-engine/model-catalog';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { matchesTurnModel } from './chat-send-route-facts';
import { hasLostGatewayRoute } from '@canopy/execution-engine/lib/gateway-model-availability';
import { parseAgentRouteModelId } from '@canopy/execution-engine/types/agent-models';
import { getAgentModel } from '../agents/agent-model-store';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';
import { organizationAgentGateAllows } from '../organization-capabilities/agent-gate';

export interface AgentRunsAs {
  readonly model: string;
  readonly harness:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'opencode'
    | 'antigravity';
  readonly picks: ChatTabPluginSelections;
}

export type AgentStaysInApp =
  | 'agent_unavailable'
  | 'model_only_in_app'
  | 'picks_not_ready';

export function nativeChatHarness(
  model: string,
  provider: string | undefined,
): 'claude' | 'codex' | undefined {
  if (hasLostGatewayRoute(model)) return undefined;
  const harness = resolveFreshPinHarness(model, { intent: 'turn-routing' });
  return (harness === 'claude' || harness === 'codex') &&
    requireProviderForModel(model) === harness &&
    (provider === undefined || provider === harness)
    ? harness
    : undefined;
}

export async function agentRunsAs(
  model: string,
  provider: string | undefined,
  projectId: string,
): Promise<AgentRunsAs | AgentStaysInApp> {
  const route = parseAgentRouteModelId(model);
  try {
    const agent = await getAgentModel(route?.agentId ?? model, projectId);
    if (!agent || !(await organizationAgentGateAllows(projectId, agent.id)))
      return 'agent_unavailable';
    const { pluginSelections: picks } = agent;
    if (picks.bundleIds?.length || picks.unresolvedCapabilities?.length)
      return 'picks_not_ready';
    const runs = route?.baseModel ?? agent.baseModel;
    if (usesPersonalTurnHost(provider) && isCoworkWorkspace(projectId)) {
      const selectable = route
        ? isSelectableAgentOverrideModel(runs)
        : isBaseModelSelectableForAgent(runs);
      return selectable &&
        matchesTurnModel(provider, runs) &&
        resolveFreshPinHarness(runs, { intent: 'turn-routing' }) === provider
        ? { model: runs, harness: provider, picks }
        : 'model_only_in_app';
    }
    const harness = nativeChatHarness(runs, provider);
    return harness ? { model: runs, harness, picks } : 'model_only_in_app';
  } catch (error) {
    logMainProcessWarn("[chat] Couldn't read a chat's Agent", error);
    return 'agent_unavailable';
  }
}

export async function modelPaidFor(
  model: string,
  projectId: string,
): Promise<string> {
  if (!isAgentModel(model)) return model;
  const route = parseAgentRouteModelId(model);
  return (
    route?.baseModel ??
    (await getAgentModel(model, projectId))?.baseModel ??
    model
  );
}
