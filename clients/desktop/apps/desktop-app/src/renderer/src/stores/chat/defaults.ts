import {
  AI_GATEWAY_MODELS,
  ANTIGRAVITY_MODELS,
  CLAUDE_MODELS,
  CODEX_ACCOUNT_MODELS,
  CODEX_MODELS,
  DEFAULT_APP_ADVISOR_MODEL,
  DEFAULT_MODEL,
  PIPELINE_EDITOR_PROJECT_ID,
  OLLAMA_MODELS,
  clampThinkingLevelForModel,
  getExecutionHarnessForModel,
  getProviderForModel,
  hasHydratedGatewayCatalog,
  hasHydratedModelRegistry,
  isAgentModel,
  isOllamaModel,
  isSelectableOllamaModel,
  resolveKnownModel,
  resolveDefaultChatModel,
  resolveOverallDefault,
  type AgentModelConfig,
  type AgentProviderType,
  type ChatBillingFramework,
  type ChatInterfaceMode,
  type ChatModel,
  type ProviderModelSelection,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  isModelBlocked,
  isModelBlockedTriState,
} from '@canopy/desktop-shared/lib/model-policy';
import {
  ANTIGRAVITY_DEFAULT_WRITE_APPROVAL_VERIFIED,
  botStartThinkingLevel,
  isCodexModelAvailableToAccount,
  isGuestAllowedCreditsModel,
  listCreditsLaneModels,
  personalGatewayEquivalentModel,
  personalGatewayStandsIn,
  repairLaneDefaults,
  resolveDefaultModelLane,
  unbillableBuiltInProvider,
  type BillingLane,
  type DefaultModelLaneResolution,
  type EnforcedOrgGatewayLane,
  type LaneModelDefaults,
  type PersonalGatewayLane,
} from '@canopy/desktop-shared/lib/default-model-lane';
import {
  gatewayRequirementForOwner,
  listPersonalGatewayDefaultModels,
} from '@canopy/desktop-shared/lib/org-model-gateway';
import { isGatewayRoutableModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import { isCoworkChatTarget } from '@/lib/cowork';
import { codexSpeedFields, withoutCodexSpeed } from './codex-speed';
import { getEffectiveClaudeChatInterfaceMode } from '@/lib/claude-tui-chats';
import {
  getRendererModelGatewayEnforced,
  getRendererModelGatewayIndex,
  getRendererModelPolicy,
  getRendererModelPolicyForOwner,
  isRendererModelExcludedByGateway,
  isRendererModelPolicyHydrated,
  isRendererModelPolicyReadAvailable,
  listRendererEnforcedGatewayModels,
} from '../modelPolicyRuntime';
import {
  getRendererBillingLaneAvailability,
  getRendererCodexAccountModels,
  getRendererGuestPrincipal,
  getRendererLastResolvedLane,
  getRendererOllamaReadyModels,
} from '../billingLaneRuntime';
import type { ChatState } from './state';
import { isPipelineEditorChatTarget } from './surface';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  isLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '../labsExperimentsStore';
import { readDefaultBotModel } from '@/components/settings/default-bot-model-selection';

const botsEnabled = (): boolean =>
  isLabsExperimentEnabled(
    useLabsExperimentsStore.getState().snapshot,
    BOTS_EXPERIMENT_ID,
  );

export function configuredBotStartSelection(
  defaults: Pick<
    NonNullable<ChatState['modelDefaults']>,
    | 'appAdvisorModel'
    | 'appAdvisorThinkingLevel'
    | 'defaultBotProvider'
    | 'defaultBotModelByProvider'
  > | null,
): ProviderModelSelection {
  const orchestrator = {
    model: defaults?.appAdvisorModel ?? DEFAULT_APP_ADVISOR_MODEL,
    thinkingLevel:
      defaults?.appAdvisorThinkingLevel === 'persistent'
        ? 'high'
        : (defaults?.appAdvisorThinkingLevel ?? 'high'),
  };
  if (!botsEnabled() || !defaults) return orchestrator;
  return readDefaultBotModel({
    defaultBotProvider: defaults.defaultBotProvider,
    defaultBotModelByProvider: defaults.defaultBotModelByProvider,
    appAdvisorModel: orchestrator.model,
    appAdvisorThinkingLevel: orchestrator.thinkingLevel,
  });
}

function antigravityDefaultAvailable(): boolean {
  return ANTIGRAVITY_MODELS.length > 0;
}

export function antigravityDefaultScope(
  projectId: string,
  defaults: ChatState['modelDefaults'],
): 'chat' | 'worktree' | undefined {
  if (
    projectId === PIPELINE_EDITOR_PROJECT_ID ||
    isBotProjectId(projectId) ||
    isWebCoreScope(projectId) ||
    isPairedComputerId(projectId)
  ) {
    return undefined;
  }
  if (isCoworkChatTarget(projectId)) {
    return defaults?.chatProvider === 'antigravity' ? 'chat' : undefined;
  }
  return defaults?.worktreeProvider === 'antigravity' ? 'worktree' : undefined;
}

export function canDiscoverAntigravityDefault(
  projectId: string,
  defaults: ChatState['modelDefaults'],
): boolean {
  return (
    ANTIGRAVITY_DEFAULT_WRITE_APPROVAL_VERIFIED &&
    antigravityDefaultScope(projectId, defaults) !== undefined
  );
}

function isModelAllowedTriState(model: ChatModel): boolean | undefined {
  if (isOrgGatewayExcluded(model)) return false;
  if (!isRendererModelPolicyHydrated()) return undefined;
  const blocked = isModelBlockedTriState(
    model,
    getRendererModelPolicy(),
    hasHydratedGatewayCatalog(),
  );
  return blocked === undefined ? undefined : !blocked;
}

function isModelInRegistry(model: ChatModel): boolean {
  return resolveKnownModel(model) !== undefined;
}

function isModelRunnableOnLane(lane: BillingLane, model: ChatModel): boolean {
  if (!isModelInRegistry(model)) return false;
  if (lane === 'claude-native') {
    return getExecutionHarnessForModel(model) === 'claude';
  }
  if (lane === 'codex-native') {
    return getExecutionHarnessForModel(model) === 'codex';
  }
  if (lane === 'ollama') return isSelectableOllamaModel(model);
  if (lane === 'antigravity-native') return ANTIGRAVITY_MODELS.includes(model);
  if (!hasHydratedGatewayCatalog()) return true;
  return isGatewayRoutableModel(model);
}

function isModelRunnableForAccountOnLane(
  lane: BillingLane,
  model: ChatModel,
): boolean {
  return (
    isModelRunnableOnLane(lane, model) &&
    (lane !== 'codex-native' ||
      isCodexModelAvailableToAccount(model, getRendererCodexAccountModels()))
  );
}

type OllamaLaneAccess = 'pinned' | 'only' | 'closed';

function ollamaLaneAccess(
  ollamaPinned: boolean,
  lane: DefaultModelLaneResolution | undefined,
): OllamaLaneAccess {
  if (ollamaPinned) return 'pinned';
  return lane?.outcome === 'resolved' && lane.reason === 'ollama-only'
    ? 'only'
    : 'closed';
}

function laneWalkOrder(
  resolvedLane: BillingLane | undefined,
  ollama: OllamaLaneAccess,
): BillingLane[] {
  const availability = getRendererBillingLaneAvailability();
  const base: BillingLane[] = ['claude-native', 'codex-native', 'ai-credits'];
  const ollamaLane: BillingLane = 'ollama';
  const lanes =
    ollama === 'only'
      ? [ollamaLane]
      : ollama === 'pinned'
        ? [ollamaLane, ...base]
        : base;
  const ordered = resolvedLane
    ? [resolvedLane, ...lanes.filter((lane) => lane !== resolvedLane)]
    : lanes;
  return ordered.filter((lane) => {
    if (lane === 'ollama') return ollama !== 'closed';
    if (lane === 'antigravity-native') return antigravityDefaultAvailable();
    if (lane === 'claude-native')
      return availability.claudeNativeAuth !== false;
    if (lane === 'codex-native') return availability.codexNativeAuth !== false;
    return (
      availability.creditsEligible !== false ||
      personalGatewayCreditsLane() !== undefined
    );
  });
}

function isOrgGatewayExcluded(model: ChatModel): boolean {
  return isRendererModelExcludedByGateway(model);
}

function orgGatewayLane(): EnforcedOrgGatewayLane | undefined {
  if (!getRendererModelGatewayEnforced()) return undefined;
  return {
    enforced: true,
    models: listRendererEnforcedGatewayModels(AI_GATEWAY_MODELS),
  };
}

function personalGatewayCreditsLane(): PersonalGatewayLane | undefined {
  const lane = { models: personalGatewayModels() };
  return personalGatewayStandsIn(getRendererBillingLaneAvailability(), lane)
    ? lane
    : undefined;
}

function personalGatewayModels(): readonly ChatModel[] {
  return listPersonalGatewayDefaultModels(
    getRendererModelGatewayIndex(),
    AI_GATEWAY_MODELS,
  ).filter((model) => !isOrgGatewayExcluded(model));
}

function sendableGatewayModelFilter(): (model: ChatModel) => boolean {
  const policy = getRendererModelPolicy();
  return (model) =>
    !isModelBlocked(model, policy) &&
    isModelRunnableForAccountOnLane('ai-credits', model);
}

function firstSendableGatewayModel(
  models: readonly ChatModel[] | undefined,
): ChatModel | undefined {
  return models?.find(sendableGatewayModelFilter());
}

export function firstPersonalGatewayDefaultModel(): ChatModel | undefined {
  return firstSendableGatewayModel(personalGatewayCreditsLane()?.models);
}

export function personalGatewayRouteFor(
  model: ChatModel,
  options: { readonly allowVariantFallback?: boolean } = {},
): { readonly model: ChatModel; readonly gatewayName: string } | undefined {
  const lane = personalGatewayCreditsLane();
  const routed = lane
    ? personalGatewayEquivalentModel(
        model,
        { models: lane.models.filter(sendableGatewayModelFilter()) },
        options,
      )
    : undefined;
  if (!routed) return undefined;
  const index = getRendererModelGatewayIndex();
  const gateway = index.personalOrganizationId
    ? index.byOrganization.get(index.personalOrganizationId)
    : undefined;
  return { model: routed, gatewayName: gateway?.organizationName ?? '' };
}

export function isPersonalGatewayStandingIn(): boolean {
  return personalGatewayCreditsLane() !== undefined;
}

export interface PersonalGatewaySwitch {
  readonly keyHeld: boolean;
  readonly model?: ChatModel;
  readonly unavailableReason?: string;
}

export function personalGatewaySwitch(): PersonalGatewaySwitch {
  const listed = listPersonalGatewayDefaultModels(
    getRendererModelGatewayIndex(),
    AI_GATEWAY_MODELS,
  );
  if (listed.length === 0) return { keyHeld: false };
  const usable = listed.filter((model) => !isOrgGatewayExcluded(model));
  if (usable.length === 0) {
    return {
      keyHeld: true,
      unavailableReason:
        "Your Personal gateway isn't available for organization work.",
    };
  }
  const model = firstSendableGatewayModel(usable);
  return model !== undefined
    ? { keyHeld: true, model }
    : {
        keyHeld: true,
        unavailableReason:
          "None of this gateway's models are available right now.",
      };
}

export function personalGatewaySendableModels(): readonly ChatModel[] {
  const listed = listPersonalGatewayDefaultModels(
    getRendererModelGatewayIndex(),
    AI_GATEWAY_MODELS,
  );
  const sendable = sendableGatewayModelFilter();
  return listed.filter(
    (model) => !isOrgGatewayExcluded(model) && sendable(model),
  );
}

export function nativeSendableModels(
  provider: 'claude' | 'codex' | 'antigravity',
  scope?: { owner: WorkOwner | undefined; useAccountPolicy?: boolean },
): readonly ChatModel[] {
  if (
    scope &&
    (scope.owner === undefined ||
      !isRendererModelPolicyReadAvailable() ||
      gatewayRequirementForOwner(getRendererModelGatewayIndex(), scope.owner)
        .kind !== 'unrestricted')
  ) {
    return [];
  }
  const policy = scope
    ? getRendererModelPolicyForOwner(
        scope.useAccountPolicy ? undefined : scope.owner,
      )
    : getRendererModelPolicy();
  if (provider === 'antigravity') {
    return ANTIGRAVITY_MODELS.filter((model) => !isModelBlocked(model, policy));
  }
  const lane: BillingLane =
    provider === 'claude' ? 'claude-native' : 'codex-native';
  return laneCatalog(lane).filter(
    (model) =>
      !isModelBlocked(model, policy) &&
      isModelRunnableForAccountOnLane(lane, model),
  );
}

function walkCatalog(lane: BillingLane): readonly ChatModel[] {
  if (lane !== 'ai-credits') return laneCatalog(lane);
  return personalGatewayCreditsLane()?.models ?? laneCatalog(lane);
}

function laneCatalog(lane: BillingLane): readonly ChatModel[] {
  if (lane === 'claude-native') return CLAUDE_MODELS;
  if (lane === 'codex-native')
    return [...CODEX_MODELS, ...CODEX_ACCOUNT_MODELS];
  if (lane === 'ollama') return OLLAMA_MODELS;
  if (lane === 'antigravity-native') return ANTIGRAVITY_MODELS;
  return listCreditsLaneModels();
}

function firstDispatchableModel(
  resolvedLane: BillingLane | undefined,
  ollama: OllamaLaneAccess,
): ChatModel | undefined {
  const policy = getRendererModelPolicy();
  for (const lane of laneWalkOrder(resolvedLane, ollama)) {
    const catalog =
      lane === 'ollama' && ollama === 'only'
        ? (getRendererOllamaReadyModels() ?? [])
        : walkCatalog(lane);
    for (const candidate of catalog) {
      if (isModelBlocked(candidate, policy)) continue;
      if (isOrgGatewayExcluded(candidate)) continue;
      if (!isModelRunnableForAccountOnLane(lane, candidate)) continue;
      return candidate;
    }
  }
  return undefined;
}

export function resolveFallbackDefaultModel(): ChatModel | undefined {
  const lastLane = getRendererLastResolvedLane();
  const claudeLaneExcluded =
    getRendererBillingLaneAvailability().claudeNativeAuth === false;
  const policyBlocked = isModelBlocked(DEFAULT_MODEL, getRendererModelPolicy());
  const gatewayExcluded = isOrgGatewayExcluded(DEFAULT_MODEL);
  if (!claudeLaneExcluded && !policyBlocked && !gatewayExcluded) {
    return DEFAULT_MODEL;
  }
  return firstDispatchableModel(
    lastLane === 'antigravity-native' ? undefined : lastLane,
    'closed',
  );
}

export interface SelectableDefaultResult {
  model: ChatModel;
  thinkingLevel: ThinkingLevel;
  emptyDispatchableSet: boolean;
}

function selectableDefault(
  model: ChatModel,
  thinkingLevel: ThinkingLevel,
  resolvedLane: BillingLane | undefined,
  ollama: OllamaLaneAccess,
): SelectableDefaultResult {
  const policy = getRendererModelPolicy();
  const blocked = isModelBlocked(model, policy);
  const fallback = blocked
    ? firstDispatchableModel(resolvedLane, ollama)
    : model;
  if (!fallback) {
    return { model, thinkingLevel, emptyDispatchableSet: true };
  }
  return {
    model: fallback,
    thinkingLevel: clampThinkingLevelForModel(thinkingLevel, fallback),
    emptyDispatchableSet: false,
  };
}

function laneDefaultsFor(
  byProvider: NonNullable<ChatState['modelDefaults']>['chatModelByProvider'],
): LaneModelDefaults {
  return repairLaneDefaults(
    {
      claude: byProvider.claude,
      codex: byProvider.codex,
      ollama: byProvider.ollama ?? null,
      aiCredits: byProvider.aiCredits ?? null,
    },
    {
      laneCatalog,
      isPolicyBlocked: (model) =>
        isModelBlocked(model, getRendererModelPolicy()) ||
        isOrgGatewayExcluded(model),
      isModelInRegistry,
      isLaneCatalogHydrated: (lane) =>
        lane === 'ai-credits'
          ? hasHydratedGatewayCatalog()
          : hasHydratedModelRegistry(),
      isRunnableOnLane: isModelRunnableForAccountOnLane,
      clampThinkingLevel: clampThinkingLevelForModel,
    },
  );
}

export function resolveLaneForTarget(
  projectId: string,
  modelDefaults: ChatState['modelDefaults'],
): DefaultModelLaneResolution | undefined {
  if (!modelDefaults) return undefined;
  if (!hasHydratedModelRegistry()) return undefined;
  const isStandalone = isCoworkChatTarget(projectId);
  const byProvider = isStandalone
    ? modelDefaults.chatModelByProvider
    : modelDefaults.worktreeModelByProvider;
  const preferredProvider = isStandalone
    ? modelDefaults.chatProvider
    : modelDefaults.worktreeProvider;
  if (!byProvider?.claude || !byProvider.codex) return undefined;
  const preferredSelection =
    preferredProvider === 'codex'
      ? byProvider.codex
      : preferredProvider === 'ollama'
        ? byProvider.ollama
        : byProvider.claude;
  if (
    preferredSelection &&
    (getExecutionHarnessForModel(preferredSelection.model) === undefined ||
      isOllamaModel(preferredSelection.model)) &&
    !isSelectableOllamaModel(preferredSelection.model)
  ) {
    return undefined;
  }
  const orgGateway = orgGatewayLane();
  const personalGateway = personalGatewayCreditsLane();
  const ollamaPinned = preferredProvider === 'ollama';
  const readyOllamaModels = getRendererOllamaReadyModels();
  const ollamaReady =
    readyOllamaModels === undefined ? undefined : readyOllamaModels.length > 0;
  const firstReadyOllama = ollamaPinned ? undefined : readyOllamaModels?.[0];
  const repairedDefaults = laneDefaultsFor(byProvider);
  const configuredOllama = repairedDefaults.ollama;
  const ollamaCandidate =
    firstReadyOllama !== undefined &&
    !(configuredOllama && readyOllamaModels?.includes(configuredOllama.model))
      ? {
          model: firstReadyOllama,
          thinkingLevel: clampThinkingLevelForModel('high', firstReadyOllama),
        }
      : configuredOllama;
  return resolveDefaultModelLane({
    availability: {
      ...getRendererBillingLaneAvailability(),
      antigravityNativeAuth:
        canDiscoverAntigravityDefault(projectId, modelDefaults) &&
        antigravityDefaultAvailable() &&
        Boolean(
          byProvider.antigravity &&
          isModelAllowedTriState(byProvider.antigravity.model) === true,
        ),
    },
    defaults: {
      ...repairedDefaults,
      ollama: ollamaCandidate,
      antigravity: byProvider.antigravity ?? null,
    },
    preferredProvider,
    lastResolvedLane:
      modelDefaults.lastResolvedLaneByScope?.[
        isStandalone ? 'chat' : 'worktree'
      ] ?? getRendererLastResolvedLane(),
    isModelAllowed: isModelAllowedTriState,
    isModelInRegistry,
    gatewayRoutesHydrated: hasHydratedGatewayCatalog(),
    ollamaPinned,
    ...(ollamaReady !== undefined ? { ollamaReady } : {}),
    codexAccountModels: getRendererCodexAccountModels(),
    ...(orgGateway ? { orgGateway } : {}),
    ...(personalGateway ? { personalGateway } : {}),
    guestPrincipal: getRendererGuestPrincipal(),
    clampThinkingLevel: clampThinkingLevelForModel,
  });
}

interface BotTabStart {
  readonly configured: ChatModel;
  readonly gatewayRoute: ChatModel | undefined;
  readonly selected: SelectableDefaultResult;
}

function resolveBotTabStart(
  projectId: string,
  modelDefaults: NonNullable<ChatState['modelDefaults']>,
): BotTabStart {
  const advisorLane = resolveLaneForTarget(projectId, modelDefaults);
  const advisorResolved =
    advisorLane?.outcome === 'resolved' ? advisorLane : undefined;
  const advisorResolvedLane = advisorResolved?.lane;
  const start = configuredBotStartSelection(modelDefaults);
  const configured = start.model;
  const personalGateway = advisorResolved?.personalGateway;
  const seedUndispatchable = (lane: BillingLane): boolean =>
    !isModelRunnableOnLane(lane, configured) ||
    (lane === 'ai-credits' &&
      (personalGateway !== undefined ||
        (getRendererGuestPrincipal() &&
          !isGuestAllowedCreditsModel(configured))));
  const gatewayRoute = personalGateway
    ? personalGatewayEquivalentModel(configured, {
        models: personalGateway.models.filter(sendableGatewayModelFilter()),
      })
    : undefined;
  const configuredUnbillable =
    !isAgentModel(configured) &&
    unbillableBuiltInProvider(
      configured,
      getRendererBillingLaneAvailability(),
    ) !== undefined;
  const model =
    gatewayRoute ??
    (advisorResolved &&
    advisorResolvedLane &&
    (configuredUnbillable ||
      (configured === DEFAULT_APP_ADVISOR_MODEL &&
        seedUndispatchable(advisorResolvedLane)))
      ? advisorResolved.selection.model
      : configured);
  const selected = selectableDefault(
    model,
    start.thinkingLevel,
    advisorResolvedLane,
    ollamaLaneAccess(modelDefaults.chatProvider === 'ollama', advisorLane),
  );
  if (selected.model !== configured)
    selected.thinkingLevel = botStartThinkingLevel(
      start,
      selected.model,
      botsEnabled() ? modelDefaults.defaultBotModelByProvider : undefined,
    );
  return { configured, gatewayRoute, selected };
}

export function botStartStandIn(
  projectId: string,
  modelDefaults: ChatState['modelDefaults'],
): {
  readonly configured: ChatModel;
  readonly startModel: ChatModel;
  readonly startThinkingLevel: ThinkingLevel;
} | null {
  if (!modelDefaults) return null;
  const { configured, gatewayRoute, selected } = resolveBotTabStart(
    projectId,
    modelDefaults,
  );
  if (gatewayRoute !== undefined || selected.model === configured) return null;
  return {
    configured,
    startModel: selected.model,
    startThinkingLevel: selected.thinkingLevel,
  };
}

export function resolveTabDefaults(
  projectId: string,
  modelDefaults: ChatState['modelDefaults'],
): {
  model?: ChatModel;
  providerType?: AgentProviderType;
  thinkingLevel?: ThinkingLevel;
  modelConfig?: AgentModelConfig;
} {
  if (!modelDefaults) return {};
  if (isBotProjectId(projectId)) {
    const { selected } = resolveBotTabStart(projectId, modelDefaults);
    const provider = getProviderForModel(selected.model) ?? 'codex';
    return {
      model: selected.model,
      providerType: provider,
      thinkingLevel: selected.thinkingLevel,
      modelConfig: {
        thinkingLevel: selected.thinkingLevel,
        ...providerDefaultSpeedFields(modelDefaults, provider),
      },
    };
  }
  const isStandalone = isCoworkChatTarget(projectId);
  const preferredProvider = isStandalone
    ? modelDefaults.chatProvider
    : modelDefaults.worktreeProvider;
  const byProviderForSurface = isStandalone
    ? modelDefaults.chatModelByProvider
    : modelDefaults.worktreeModelByProvider;
  const overallEntry =
    preferredProvider === 'codex'
      ? byProviderForSurface?.codex
      : preferredProvider === 'ollama'
        ? (byProviderForSurface?.ollama ?? byProviderForSurface?.claude)
        : byProviderForSurface?.claude;
  if (!overallEntry) return {};
  const persisted = isStandalone
    ? resolveOverallDefault(
        modelDefaults.chatModelByProvider,
        modelDefaults.chatProvider,
      )
    : resolveOverallDefault(
        modelDefaults.worktreeModelByProvider,
        modelDefaults.worktreeProvider,
      );
  const lane = resolveLaneForTarget(projectId, modelDefaults);
  const resolvedLane = lane?.outcome === 'resolved' ? lane.lane : undefined;
  const resolved =
    lane?.outcome === 'resolved'
      ? {
          model: lane.selection.model,
          thinkingLevel:
            lane.lane !== 'antigravity-native' &&
            lane.selection.model === persisted.model
              ? persisted.thinkingLevel
              : lane.selection.thinkingLevel,
          modelConfig:
            lane.selection.model === persisted.model
              ? persisted.modelConfig
              : undefined,
        }
      : persisted;
  const selected = selectableDefault(
    resolved.model,
    resolved.thinkingLevel,
    resolvedLane,
    ollamaLaneAccess(preferredProvider === 'ollama', lane),
  );
  const model = !getRendererModelGatewayEnforced()
    ? resolveDefaultChatModel(selected.model)
    : selected.model;
  const provider = getProviderForModel(model) ?? preferredProvider;
  return {
    model,
    providerType: provider,
    thinkingLevel: selected.thinkingLevel,
    modelConfig: {
      ...withoutCodexSpeed(resolved.modelConfig),
      thinkingLevel:
        selected.model === resolved.model
          ? (resolved.modelConfig?.thinkingLevel ?? selected.thinkingLevel)
          : selected.thinkingLevel,
      ...providerDefaultSpeedFields(modelDefaults, provider),
    },
  };
}

function providerDefaultSpeedFields(
  modelDefaults: NonNullable<ChatState['modelDefaults']>,
  provider: AgentProviderType,
): ReturnType<typeof codexSpeedFields> {
  return codexSpeedFields(
    readCodexSpeedRecord(
      (modelDefaults.modelConfigDefaultsByProvider ?? {})[provider],
    ) ?? DEFAULT_CODEX_SPEED,
  );
}

export function resolveDefaultChatInterfaceMode(
  projectId: string,
  modelDefaults: ChatState['modelDefaults'],
): ChatInterfaceMode | undefined {
  if (canDiscoverAntigravityDefault(projectId, modelDefaults)) return 'canopy';
  return getEffectiveClaudeChatInterfaceMode(
    resolvePersistedDefaultChatInterfaceMode(projectId, modelDefaults),
  );
}

export function resolveBillingSeed(
  modelDefaults: ChatState['modelDefaults'],
  projectId?: string,
): ChatBillingFramework | undefined {
  if (projectId !== undefined) {
    const lane = resolveLaneForTarget(projectId, modelDefaults);
    if (lane?.outcome === 'resolved' && lane.lane === 'antigravity-native') {
      return undefined;
    }
    if (
      lane?.outcome === 'resolved' &&
      !lane.provisional &&
      lane.lane === 'ai-credits'
    ) {
      return 'ai-credits';
    }
  }
  return rememberedBillingSeed(modelDefaults);
}

export function rememberedBillingSeed(
  modelDefaults: ChatState['modelDefaults'],
): ChatBillingFramework | undefined {
  const remembered = modelDefaults?.billingFramework;
  if (
    remembered === 'ai-credits' &&
    getRendererBillingLaneAvailability().creditsEligible === false &&
    personalGatewayCreditsLane() === undefined
  ) {
    return undefined;
  }
  return remembered;
}

export function resolveDeferredToolsAllowedDefault(
  projectId: string,
  worktreeId: string | undefined,
  defaults: ChatState['deferredToolsDefaults'],
): boolean {
  if (!defaults) return true;
  if (isBotProjectId(projectId)) {
    return defaults.deferredToolsAppAdvisorEnabled ?? true;
  }
  if (
    worktreeId !== undefined &&
    isPipelineEditorChatTarget(projectId, worktreeId)
  ) {
    return defaults.deferredToolsPipelineAssistantEnabled ?? true;
  }
  return isCoworkChatTarget(projectId)
    ? (defaults.deferredToolsStandaloneChatsEnabled ?? true)
    : (defaults.deferredToolsWorktreeChatsEnabled ?? true);
}

export function resolvePersistedDefaultChatInterfaceMode(
  projectId: string,
  modelDefaults: ChatState['modelDefaults'],
): ChatInterfaceMode | undefined {
  if (projectId === PIPELINE_EDITOR_PROJECT_ID) {
    return 'canopy';
  }
  if (!modelDefaults) return undefined;
  if (isBotProjectId(projectId)) {
    return modelDefaults.defaultAppAdvisorInterfaceMode;
  }
  return isCoworkChatTarget(projectId)
    ? modelDefaults.defaultStandaloneChatInterfaceMode
    : modelDefaults.defaultChatInterfaceMode;
}

export function resolveProviderDefaults(
  projectId: string,
  modelDefaults: ChatState['modelDefaults'],
  provider: AgentProviderType,
): { model?: ChatModel; thinkingLevel?: ThinkingLevel } {
  if (!modelDefaults) return {};
  const byProvider = isCoworkChatTarget(projectId)
    ? modelDefaults.chatModelByProvider
    : modelDefaults.worktreeModelByProvider;
  return byProvider[provider] ?? {};
}
