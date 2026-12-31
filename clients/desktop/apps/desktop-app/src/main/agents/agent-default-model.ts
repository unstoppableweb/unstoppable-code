import { modelDefaultsScope } from '@canopy/core-runtime/node/preferences/domain';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { isSelectableAgentOverrideModel } from '@canopy/execution-engine/model-catalog';
import { AgentModelSelectionError } from '@canopy/execution-engine/lib/agent-model-selection';
import {
  AGENT_MODELS,
  PIPELINE_EDITOR_PROJECT_ID,
  isAgentModel,
  isInheritingAgentModel,
  resolveAgentModelDefinition,
  type ChatModel,
  type ModelHarness,
  type PreferencesData,
  type ProviderModelSelection,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  formatAgentRouteModelId,
  parseAgentRouteModelId,
} from '@canopy/protocol/agents';
import {
  approvalCompatibleDefaultProvider,
  NoDispatchableModelError,
  requireLaneAwareDefaultSelection,
  resolveDefaultBotModelSelection,
} from '../lib/default-model-lane-resolver';
import { requireSavedLocalDefaultKept } from '../lib/saved-local-default';
import { readPreferencesFile } from '../lib/preferences-store';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import type { AuthorizationFactsReadOptions } from '../canopy-runtime/daemon-chat-authorization-facts-route';

interface AgentDestinationDefaultOptions {
  approvalCompatibleDefault?: boolean;
  keepSavedLocalDefault?: boolean;
  persistLane?: boolean;
  preferences?: PreferencesData;
  workOwner?: WorkOwner | undefined;
}

export async function resolveBotChatStartSelection(
  preferences: PreferencesData,
  projectId: string,
  options?: { persistLane?: boolean | undefined },
): Promise<ProviderModelSelection> {
  const { isBotsExperimentEnabled } = await import('../bots/gate');
  return resolveDefaultBotModelSelection(preferences, {
    botsEnabled: isBotsExperimentEnabled(),
    projectId,
    ...(options?.persistLane !== undefined
      ? { persistLane: options.persistLane }
      : {}),
  });
}

export async function resolveAgentDestinationDefaultModel(
  projectId: string | undefined,
  options?: AgentDestinationDefaultOptions,
): Promise<ChatModel> {
  const preferences = options?.preferences ?? (await readPreferencesFile());
  if (projectId !== undefined && isBotProjectId(projectId)) {
    return (
      await resolveBotChatStartSelection(preferences, projectId, {
        persistLane: options?.persistLane,
      })
    ).model;
  }
  const scope =
    projectId === PIPELINE_EDITOR_PROJECT_ID
      ? 'chat'
      : modelDefaultsScope({
          coworkProject:
            projectId !== undefined && isCoworkWorkspace(projectId),
        });
  const keepSavedLocalDefault =
    options?.approvalCompatibleDefault || options?.keepSavedLocalDefault
      ? await requireSavedLocalDefaultKept(scope, preferences)
      : undefined;
  const selection = await requireLaneAwareDefaultSelection(
    preferences,
    scope,
    {
      workspaceId: projectId ?? null,
      ...(options?.workOwner && { workOwner: options.workOwner }),
    },
    options?.approvalCompatibleDefault
      ? approvalCompatibleDefaultProvider(preferences, scope)
      : undefined,
    false,
    options?.persistLane,
  );
  keepSavedLocalDefault?.(selection.model);
  return selection.model;
}

const CATALOG_AGENT_DEFAULT_TTL_MS = 2_000;
const catalogAgentDefaults = new Map<
  string,
  { at: number; model: Promise<ChatModel | undefined> }
>();

export async function resolveCatalogAgentDefaultModel(
  projectId: string,
): Promise<ChatModel | undefined> {
  const { prepareAgentCatalogCompatibility } =
    await import('../remote-projection/agent-catalog-compatibility');
  await prepareAgentCatalogCompatibility(projectId);
  if (!AGENT_MODELS.some((model) => isInheritingAgentModel(model)))
    return undefined;
  const now = Date.now();
  const cached = catalogAgentDefaults.get(projectId);
  if (cached && now - cached.at < CATALOG_AGENT_DEFAULT_TTL_MS)
    return cached.model;
  const model = resolveAgentDestinationDefaultModel(projectId).catch(
    (): undefined => undefined,
  );
  catalogAgentDefaults.set(projectId, { at: now, model });
  return model;
}

const DEFAULT_MODEL_PREFERENCE_KEYS = [
  'defaultChatProvider',
  'defaultChatModelByProvider',
  'defaultWorktreeProvider',
  'defaultWorktreeModelByProvider',
  'defaultBotProvider',
  'defaultBotModelByProvider',
  'appAdvisorModel',
] as const satisfies readonly (keyof PreferencesData)[];

export async function refreshCatalogAgentDefaults(
  changedKeys: ReadonlySet<string>,
): Promise<void> {
  if (!DEFAULT_MODEL_PREFERENCE_KEYS.some((key) => changedKeys.has(key)))
    return;
  catalogAgentDefaults.clear();
  if (!AGENT_MODELS.some((model) => isInheritingAgentModel(model))) return;
  const { notifyModelCatalogChanged } =
    await import('../remote-projection/agent-catalog-compatibility');
  await notifyModelCatalogChanged();
}

export function formatInheritedAgentRoute(
  agentId: string,
  defaultModel: ChatModel,
): string {
  if (isAgentModel(defaultModel)) {
    throw new AgentModelSelectionError(
      'model_unavailable',
      `Agent "${agentId}" uses the default model, but the default model is an Agent. Choose a provider model as the default in Settings, or choose a base model for this Agent.`,
    );
  }
  return formatAgentRouteModelId(agentId, defaultModel);
}

export function assertAgentRouteModel(
  model: ChatModel,
  storedModel?: ChatModel,
): void {
  const route = parseAgentRouteModelId(model);
  if (!route) {
    if (isAgentModel(model) && model.includes('@'))
      throw new AgentModelSelectionError(
        'model_unavailable',
        'This Agent model route is not selectable. Choose another model.',
      );
    return;
  }
  if (!resolveAgentModelDefinition(route.agentId))
    throw new AgentModelSelectionError(
      'agent_unavailable',
      'The selected Agent is not available. Choose another Agent.',
    );
  assertAgentRouteBaseAvailable(model, storedModel);
}

function assertAgentRouteBaseAvailable(
  model: ChatModel,
  storedModel?: ChatModel,
): void {
  const route = parseAgentRouteModelId(model);
  if (!route || isSelectableAgentOverrideModel(route.baseModel)) return;
  const name =
    resolveAgentModelDefinition(route.agentId)?.name ?? route.agentId;
  throw new AgentModelSelectionError(
    'model_unavailable',
    model === storedModel
      ? `Agent "${name}" is set to unavailable model "${route.baseModel}". Choose another model.`
      : `Agent "${name}" cannot run on model "${route.baseModel}" because that model is not selectable. Choose another model.`,
  );
}

export async function assertAgentModelAdmission(
  model: ChatModel,
  target: {
    projectId: string;
    worktreeId?: string;
    chatId?: string;
    executionHarness?: ModelHarness;
  },
  options?: AuthorizationFactsReadOptions,
): Promise<void> {
  if (!isAgentModel(model)) return;
  assertAgentRouteModel(model);
  const { resolveAgentModelRuntime } = await import('./agent-model-runtime');
  const runtime = await resolveAgentModelRuntime({
    model,
    projectId: target.projectId,
    executionHarness: target.executionHarness,
  });
  const { resolveAiCreditsScopeOwner } = await import('./work-owner');
  const owner = await resolveAiCreditsScopeOwner(
    { kind: 'work', ...target },
    options,
  );
  if (!owner)
    throw new AgentModelSelectionError(
      'agent_unavailable',
      'The owner of the target chat could not be checked. Try again later.',
    );
  const { isModelBlockedByStoredPolicy } =
    await import('../lib/model-policy-state');
  if (await isModelBlockedByStoredPolicy(runtime.runtimeModel, owner))
    throw new AgentModelSelectionError(
      'policy_blocked',
      `Model "${runtime.runtimeModel}" is blocked by your organization policy. Choose another model.`,
    );
}

export async function resolveSendModelPin(
  projectId: string,
  stored: ChatModel | undefined,
  requested: ChatModel | undefined,
  target?: {
    worktreeId?: string;
    chatId?: string;
    executionHarness?: ModelHarness;
    approvalCompatibleDefault?: boolean;
  },
): Promise<ChatModel | undefined> {
  const selected = requested ?? stored;
  if (selected === undefined) return undefined;
  assertAgentRouteModel(selected, stored);
  const pinned = await pinSelectedAgent(projectId, stored, selected, target);
  assertAgentRouteBaseAvailable(pinned ?? selected, stored);
  await assertAgentModelAdmission(pinned ?? selected, { projectId, ...target });
  return pinned;
}

async function pinSelectedAgent(
  projectId: string,
  stored: ChatModel | undefined,
  selected: ChatModel,
  options?: { approvalCompatibleDefault?: boolean },
): Promise<ChatModel | undefined> {
  if (!isInheritingAgentModel(selected)) return undefined;
  if (
    stored !== undefined &&
    parseAgentRouteModelId(stored)?.agentId === selected
  )
    return stored;
  return pinInheritingAgentToDestination(selected, projectId, options);
}

export async function pinInheritingAgentToDestination(
  model: ChatModel,
  projectId: string,
  options?: AgentDestinationDefaultOptions,
): Promise<ChatModel> {
  assertAgentRouteModel(model);
  let selected = model;
  if (isInheritingAgentModel(model)) {
    try {
      selected = formatInheritedAgentRoute(
        model,
        await resolveAgentDestinationDefaultModel(projectId, options),
      );
    } catch (error) {
      if (!(error instanceof NoDispatchableModelError)) throw error;
      throw new AgentModelSelectionError(
        'destination_default_unavailable',
        "Couldn't use this Agent because no default model is available. Choose another model or set an available default in Settings.",
      );
    }
  }
  assertAgentRouteBaseAvailable(selected);
  return selected;
}
