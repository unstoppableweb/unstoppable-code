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

interface AgentDestinationDefaultOptions {
  approvalCompatibleDefault?: boolean;
  /**
   * The default is taken by a send nobody sees first (a creation's first
   * message): a saved local (Ollama) default that cannot run refuses it.
   */
  keepSavedLocalDefault?: boolean;
  persistLane?: boolean;
  preferences?: PreferencesData;
}

/**
 * The model and thinking level a new chat of the Bot behind `projectId`
 * starts on when it names none: the Default Bot model with the `bots` Labs
 * experiment on, otherwise the Orchestrator's model exactly as before.
 */
export async function resolveBotChatStartSelection(
  preferences: PreferencesData,
  projectId: string,
  options?: { persistLane?: boolean | undefined },
): Promise<ProviderModelSelection> {
  // Lazy, as in the memory policy: the gate loads the Labs runtime.
  const { isBotsExperimentEnabled } = await import('../bots/gate');
  return resolveDefaultBotModelSelection(preferences, {
    botsEnabled: isBotsExperimentEnabled(),
    projectId,
    ...(options?.persistLane !== undefined
      ? { persistLane: options.persistLane }
      : {}),
  });
}

/**
 * The Settings default a new chat in `projectId` would start on, used to
 * materialize an Agent that inherits the default model. Mirrors the
 * destination's own default: the model a new App Advisor chat starts on, otherwise the
 * chat lane default for Cowork and the Pipeline Assistant, or the worktree
 * lane default.
 */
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
    projectId !== undefined &&
    (isCoworkWorkspace(projectId) || projectId === PIPELINE_EDITOR_PROJECT_ID)
      ? 'chat'
      : 'worktree';
  // An unattended send (the one caller that asks for an approval-compatible
  // default) and a creation's first message show nobody the model an
  // inheriting Agent is pinned to, so a saved local (Ollama) default that
  // cannot run refuses them.
  const keepSavedLocalDefault =
    options?.approvalCompatibleDefault || options?.keepSavedLocalDefault
      ? await requireSavedLocalDefaultKept(scope, preferences)
      : undefined;
  const selection = await requireLaneAwareDefaultSelection(
    preferences,
    scope,
    { workspaceId: projectId ?? null },
    options?.approvalCompatibleDefault
      ? approvalCompatibleDefaultProvider(preferences, scope)
      : undefined,
    // Answers "what would this chat start on?" without restamping the
    // Portal catalog projection.
    false,
    options?.persistLane,
  );
  keepSavedLocalDefault?.(selection.model);
  return selection.model;
}

// Catalogs are rebuilt on every streamed message; this bounds the default
// resolutions they trigger.
const CATALOG_AGENT_DEFAULT_TTL_MS = 2_000;
const catalogAgentDefaults = new Map<
  string,
  { at: number; model: Promise<ChatModel | undefined> }
>();

/**
 * The model a Portal catalog for `projectId` describes an Agent on the default
 * model by: the default that destination pins it to. Undefined while no such
 * Agent exists, or when the destination has no usable default.
 */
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

export function resetCatalogAgentDefaultModelsForTests(): void {
  catalogAgentDefaults.clear();
}

/** The settings a destination's default model resolves from. */
const DEFAULT_MODEL_PREFERENCE_KEYS = [
  'defaultChatProvider',
  'defaultChatModelByProvider',
  'defaultWorktreeProvider',
  'defaultWorktreeModelByProvider',
  'defaultBotProvider',
  'defaultBotModelByProvider',
  'appAdvisorModel',
] as const satisfies readonly (keyof PreferencesData)[];

/**
 * After a default-model setting changes, drop cached destination defaults and
 * re-project loaded Portal catalogs, so Default-model Agent rows follow it.
 */
export async function refreshCatalogAgentDefaults(
  changedKeys: ReadonlySet<string>,
): Promise<void> {
  if (!DEFAULT_MODEL_PREFERENCE_KEYS.some((key) => changedKeys.has(key)))
    return;
  catalogAgentDefaults.clear();
  if (!AGENT_MODELS.some((model) => isInheritingAgentModel(model))) return;
  // Lazy: the Portal bus reaches services that import this module.
  const { notifyModelCatalogChanged } =
    await import('../remote-projection/agent-catalog-compatibility');
  await notifyModelCatalogChanged();
}

/**
 * Chat model id pinning an inheriting Agent to a resolved default. A default
 * that is itself an Agent would nest Agents, so it is refused.
 */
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

/** Validate the selected route, not the Agent's (possibly stale) default. */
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

/** Target-aware, read-only Agent admission before any chat mutation. Approval remains a separate host gate. */
export async function assertAgentModelAdmission(
  model: ChatModel,
  target: {
    projectId: string;
    worktreeId?: string;
    chatId?: string;
    executionHarness?: ModelHarness;
  },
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
  const owner = await resolveAiCreditsScopeOwner({ kind: 'work', ...target });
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

/**
 * The route a send must carry, settled before anything about the send is
 * saved or queued; undefined when the selection needs no pin. The selection is
 * the requested model, else the chat's stored one. A chat already on this
 * Agent's route keeps it, so Settings changes never reroute it. Throws for a
 * nested default, an unusable model, or incompatible Agent resources.
 */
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
  // Whatever the send carries is checked: the selection, a route the chat
  // keeps, or one pinned just now.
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

/**
 * Pin a bare inheriting Agent to the default of the chat it is chosen for;
 * any other model is returned unchanged. Throws when no default is usable.
 */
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
