import type { AgentProviderType } from '../agent-providers';
import type { ChatModel } from '../chat-models';
import { DEFAULT_CREDITS_CODEX_MODEL } from '../preferences/constants';
import type { BillingLane, ProviderModelSelection } from '../preferences';
import { GUEST_ALLOWED_MODELS } from './guest-model-access';

export interface LaneModelRegistry {
  executionHarness(model: string): string | undefined;
  isAntigravity(model: string): boolean;
  isSelectableOllama(model: string): boolean;
  isGatewayRoutable(model: string): boolean;
  isGuestAllowed(model: string): boolean;
  modelForGateway(id: string): string | undefined;
  equivalentModel(
    model: string,
    gateway: PersonalGatewayLane,
  ): string | undefined;
}
export const ANTIGRAVITY_DEFAULT_WRITE_APPROVAL_VERIFIED: boolean = false;
export interface BillingLaneAvailability {
  claudeNativeAuth: boolean | undefined;
  codexNativeAuth: boolean | undefined;
  antigravityNativeAuth?: boolean;
  creditsEligible: boolean | undefined;
  claudeNativeAuthInconclusive?: boolean;
}

export interface LaneModelDefaults {
  claude: ProviderModelSelection;
  codex: ProviderModelSelection;
  ollama: ProviderModelSelection | null;
  antigravity?: ProviderModelSelection | null;
  aiCredits?: ProviderModelSelection | null;
}

export const CREDITS_LANE_DEFAULT_CANDIDATES = [
  'deepseek-v4-pro',
  DEFAULT_CREDITS_CODEX_MODEL,
] as const;

export interface EnforcedOrgGatewayLane {
  enforced: boolean;
  models: readonly ChatModel[];
}

export interface PersonalGatewayLane {
  models: readonly ChatModel[];
}

export function personalGatewayStandsIn(
  availability: BillingLaneAvailability,
  personalGateway: PersonalGatewayLane | undefined,
): personalGateway is PersonalGatewayLane {
  if ((personalGateway?.models.length ?? 0) === 0) return false;
  if (availability.creditsEligible === false) return true;
  return (
    availability.creditsEligible === undefined &&
    availability.claudeNativeAuth === false &&
    availability.codexNativeAuth === false
  );
}

export type DefaultModelLaneResolution =
  | {
      outcome: 'resolved';
      lane: BillingLane;
      selection: ProviderModelSelection;
      provisional: boolean;
      reason:
        | 'pinned'
        | 'ollama-only'
        | 'claude-native'
        | 'codex-native'
        | 'antigravity-native'
        | 'ai-credits'
        | 'last-known-lane'
        | 'policy-fallback';
      personalGateway?: PersonalGatewayLane;
    }
  | {
      outcome: 'no-dispatchable-model';
      missing: 'billing-lane' | 'policy-allowance' | 'both';
      lanesNeeded: readonly BillingLane[];
      hasPolicyAllowedLane: boolean;
    };

export function isCodexModelAvailableToAccount(
  model: string,
  accountModels: ReadonlySet<string> | null | undefined,
): boolean {
  if (!accountModels || accountModels.size === 0) return true;
  return accountModels.has(model);
}

export interface LaneDefaultRepairHooks {
  laneCatalog: (lane: BillingLane) => readonly ChatModel[];
  isPolicyBlocked: (model: ChatModel) => boolean;
  isModelInRegistry: (model: ChatModel) => boolean;
  isLaneCatalogHydrated: (lane: BillingLane) => boolean;
  isRunnableOnLane: (lane: BillingLane, model: ChatModel) => boolean;
  clampThinkingLevel: (
    level: ProviderModelSelection['thinkingLevel'],
    model: ChatModel,
  ) => ProviderModelSelection['thinkingLevel'];
}

function isDefinitelyUnusableOnLane(
  lane: BillingLane,
  model: ChatModel,
  hooks: LaneDefaultRepairHooks,
): boolean {
  if (hooks.isPolicyBlocked(model)) return true;
  if (!hooks.isModelInRegistry(model)) {
    return hooks.isLaneCatalogHydrated(lane);
  }
  return !hooks.isRunnableOnLane(lane, model);
}

function repairOneLaneDefault(
  lane: BillingLane,
  selection: ProviderModelSelection | null,
  hooks: LaneDefaultRepairHooks,
): ProviderModelSelection | null {
  if (!selection) return selection;
  if (!isDefinitelyUnusableOnLane(lane, selection.model, hooks)) {
    return selection;
  }
  let repaired: ChatModel | undefined;
  for (const candidate of hooks.laneCatalog(lane)) {
    if (hooks.isPolicyBlocked(candidate)) continue;
    if (!hooks.isRunnableOnLane(lane, candidate)) continue;
    repaired = candidate;
    break;
  }
  return repaired
    ? {
        ...selection,
        model: repaired,
        thinkingLevel: hooks.clampThinkingLevel(
          selection.thinkingLevel,
          repaired,
        ),
      }
    : selection;
}

export function repairLaneDefaults(
  defaults: LaneModelDefaults,
  hooks: LaneDefaultRepairHooks,
): LaneModelDefaults {
  const claude = repairOneLaneDefault('claude-native', defaults.claude, hooks);
  const codex = repairOneLaneDefault('codex-native', defaults.codex, hooks);
  return {
    claude: claude ?? defaults.claude,
    codex: codex ?? defaults.codex,
    ollama: repairOneLaneDefault('ollama', defaults.ollama ?? null, hooks),
    aiCredits: defaults.aiCredits
      ? repairOneLaneDefault('ai-credits', defaults.aiCredits, hooks)
      : null,
  };
}

function laneAvailability(
  lane: BillingLane,
  availability: BillingLaneAvailability,
  ollamaPinned: boolean,
  orgGateway?: EnforcedOrgGatewayLane,
  personalGateway?: PersonalGatewayLane,
): boolean | undefined {
  switch (lane) {
    case 'claude-native':
      return availability.claudeNativeAuth;
    case 'codex-native':
      return availability.codexNativeAuth;
    case 'antigravity-native':
      return (
        ANTIGRAVITY_DEFAULT_WRITE_APPROVAL_VERIFIED &&
        availability.antigravityNativeAuth === true
      );
    case 'ai-credits':
      return orgGateway?.enforced === true ||
        personalGatewayStandsIn(availability, personalGateway)
        ? true
        : availability.creditsEligible;
    case 'ollama':
      return ollamaPinned;
  }
}

function providerLane(provider: AgentProviderType): BillingLane {
  if (provider === 'codex') return 'codex-native';
  if (provider === 'ollama') return 'ollama';
  if (provider === 'antigravity') return 'antigravity-native';
  return 'claude-native';
}

function defaultCandidates(
  registry: LaneModelRegistry,
  lane: BillingLane,
  defaults: LaneModelDefaults,
  preferredProvider: AgentProviderType,
  creditsCandidates: readonly ChatModel[],
  helperCandidates: boolean,
  clampThinkingLevel?: (
    level: ProviderModelSelection['thinkingLevel'],
    model: ChatModel,
  ) => ProviderModelSelection['thinkingLevel'],
  orgGateway?: EnforcedOrgGatewayLane,
  personalGateway?: PersonalGatewayLane,
): ProviderModelSelection[] {
  if (lane === 'claude-native') return [defaults.claude];
  if (lane === 'codex-native') return [defaults.codex];
  if (lane === 'ollama') return defaults.ollama ? [defaults.ollama] : [];
  if (lane === 'antigravity-native') {
    const selection = defaults.antigravity;
    if (helperCandidates || !selection) return [];
    return [
      {
        ...selection,
        thinkingLevel:
          clampThinkingLevel?.(selection.thinkingLevel, selection.model) ??
          selection.thinkingLevel,
      },
    ];
  }
  if (orgGateway?.enforced === true) {
    return orgGateway.models.map((model) => ({
      model,
      thinkingLevel: clampThinkingLevel
        ? clampThinkingLevel('high', model)
        : 'high',
    }));
  }
  if (personalGateway) {
    const configured: ProviderModelSelection[] = helperCandidates
      ? creditsCandidates.map((model) => ({ model, thinkingLevel: 'high' }))
      : preferredProvider === 'codex'
        ? [defaults.codex, defaults.claude]
        : [defaults.claude, defaults.codex];
    if (!helperCandidates && defaults.aiCredits) {
      configured.unshift(defaults.aiCredits);
    }
    const candidates: ProviderModelSelection[] = [];
    const add = (
      model: ChatModel,
      level: ProviderModelSelection['thinkingLevel'],
    ): void => {
      if (candidates.some((candidate) => candidate.model === model)) return;
      candidates.push({
        model,
        thinkingLevel: clampThinkingLevel
          ? clampThinkingLevel(level, model)
          : level,
      });
    };
    for (const selection of configured) {
      const model = registry.equivalentModel(selection.model, personalGateway);
      if (model) add(model, selection.thinkingLevel);
    }
    for (const model of personalGateway.models) add(model, 'high');
    return candidates;
  }
  if (defaults.aiCredits) return [defaults.aiCredits];
  return creditsCandidates.map((model) => ({
    model,
    thinkingLevel: clampThinkingLevel
      ? clampThinkingLevel('high', model)
      : 'high',
  }));
}

function laneCandidates(
  registry: LaneModelRegistry,
  lane: BillingLane,
  defaults: LaneModelDefaults,
  preferredProvider: AgentProviderType,
  creditsCandidates: readonly ChatModel[],
  helperCandidates: boolean,
  guestPrincipal: boolean,
  clampThinkingLevel?: (
    level: ProviderModelSelection['thinkingLevel'],
    model: ChatModel,
  ) => ProviderModelSelection['thinkingLevel'],
  orgGateway?: EnforcedOrgGatewayLane,
  personalGateway?: PersonalGatewayLane,
): ProviderModelSelection[] {
  const candidates = defaultCandidates(
    registry,
    lane,
    defaults,
    preferredProvider,
    creditsCandidates,
    helperCandidates,
    clampThinkingLevel,
    orgGateway,
    personalGateway,
  );
  if (lane !== 'ai-credits' || !guestPrincipal || personalGateway) {
    return candidates;
  }
  const allowed = candidates.filter((selection) =>
    registry.isGuestAllowed(selection.model),
  );
  for (const entry of GUEST_ALLOWED_MODELS) {
    const model = registry.modelForGateway(entry.gatewayId) ?? entry.id;
    if (allowed.some((selection) => selection.model === model)) continue;
    allowed.push({
      model,
      thinkingLevel: clampThinkingLevel
        ? clampThinkingLevel('high', model)
        : 'high',
    });
  }
  return allowed;
}

function runnableOnLane(
  registry: LaneModelRegistry,
  lane: BillingLane,
  model: ChatModel,
  gatewayRoutesHydrated: boolean,
  isModelInRegistry: (model: ChatModel) => boolean,
  codexAccountModels: ReadonlySet<string> | null | undefined,
): { runnable: boolean; provisional: boolean } {
  if (lane === 'claude-native' || lane === 'codex-native') {
    return {
      runnable:
        isModelInRegistry(model) &&
        registry.executionHarness(model) ===
          (lane === 'claude-native' ? 'claude' : 'codex') &&
        (lane === 'claude-native' ||
          isCodexModelAvailableToAccount(model, codexAccountModels)),
      provisional: false,
    };
  }
  if (lane === 'antigravity-native') {
    return { runnable: registry.isAntigravity(model), provisional: false };
  }
  if (lane === 'ollama') {
    return {
      runnable: isModelInRegistry(model) && registry.isSelectableOllama(model),
      provisional: false,
    };
  }
  if (!gatewayRoutesHydrated) {
    return { runnable: isModelInRegistry(model), provisional: true };
  }
  return {
    runnable: isModelInRegistry(model) && registry.isGatewayRoutable(model),
    provisional: false,
  };
}

export interface DefaultModelLaneInput {
  availability: BillingLaneAvailability;
  defaults: LaneModelDefaults;
  preferredProvider: AgentProviderType;
  lastResolvedLane: BillingLane | undefined;
  isModelAllowed: (model: ChatModel) => boolean | undefined;
  isModelInRegistry: (model: ChatModel) => boolean;
  gatewayRoutesHydrated: boolean;
  ollamaPinned: boolean;
  ollamaReady?: boolean;
  creditsCandidates?: readonly ChatModel[];
  orgGateway?: EnforcedOrgGatewayLane;
  personalGateway?: PersonalGatewayLane;
  codexAccountModels?: ReadonlySet<string> | null;
  guestPrincipal?: boolean;
  clampThinkingLevel?: (
    level: ProviderModelSelection['thinkingLevel'],
    model: ChatModel,
  ) => ProviderModelSelection['thinkingLevel'];
}

export function decideDefaultModelLane(
  input: DefaultModelLaneInput,
  registry: LaneModelRegistry,
): DefaultModelLaneResolution {
  const creditsCandidates =
    input.creditsCandidates ?? CREDITS_LANE_DEFAULT_CANDIDATES;
  const personalGateway = personalGatewayStandsIn(
    input.availability,
    input.personalGateway,
  )
    ? input.personalGateway
    : undefined;
  const preferredLane = providerLane(input.preferredProvider);
  const baseOrder: BillingLane[] = [
    'claude-native',
    'codex-native',
    'ai-credits',
  ];
  const ollamaOnly =
    !input.ollamaPinned &&
    input.ollamaReady === true &&
    baseOrder.every(
      (lane) =>
        laneAvailability(
          lane,
          input.availability,
          false,
          input.orgGateway,
          personalGateway,
        ) === false,
    );
  const ollamaLaneOpen = input.ollamaPinned || ollamaOnly;
  const order: BillingLane[] = input.ollamaPinned
    ? ['ollama', ...baseOrder]
    : ollamaOnly
      ? [
          ...(preferredLane === 'antigravity-native' ? [preferredLane] : []),
          'ollama',
        ]
      : [
          ...(preferredLane === 'ollama' ? [] : [preferredLane]),
          ...baseOrder.filter((lane) => lane !== preferredLane),
        ];
  const isConfirmed = (lane: BillingLane): boolean =>
    laneAvailability(
      lane,
      input.availability,
      ollamaLaneOpen,
      input.orgGateway,
      personalGateway,
    ) === true;
  const afterLastConfirmed = (): number => {
    let insertAt = 0;
    order.forEach((lane, index) => {
      if (isConfirmed(lane)) insertAt = index + 1;
    });
    return insertAt;
  };
  if (
    input.availability.claudeNativeAuth === undefined &&
    input.availability.claudeNativeAuthInconclusive === true &&
    input.lastResolvedLane !== 'claude-native' &&
    isConfirmed('ai-credits')
  ) {
    const claudeIndex = order.indexOf('claude-native');
    if (claudeIndex !== -1) {
      order.splice(claudeIndex, 1);
      order.splice(afterLastConfirmed(), 0, 'claude-native');
    }
  }
  if (
    input.lastResolvedLane &&
    laneAvailability(
      input.lastResolvedLane,
      input.availability,
      ollamaLaneOpen,
      input.orgGateway,
      personalGateway,
    ) === undefined
  ) {
    order.splice(afterLastConfirmed(), 0, input.lastResolvedLane);
  }

  let preferredHadNoDispatchableModel = false;
  const seen = new Set<BillingLane>();
  for (const lane of order) {
    if (seen.has(lane)) continue;
    seen.add(lane);
    const available = laneAvailability(
      lane,
      input.availability,
      ollamaLaneOpen,
      input.orgGateway,
      personalGateway,
    );
    if (available === false) continue;
    for (const selection of laneCandidates(
      registry,
      lane,
      input.defaults,
      input.preferredProvider,
      creditsCandidates,
      input.creditsCandidates !== undefined,
      input.guestPrincipal === true,
      input.clampThinkingLevel,
      input.orgGateway,
      personalGateway,
    )) {
      const allowed = input.isModelAllowed(selection.model);
      if (allowed === false) continue;
      const runtime = runnableOnLane(
        registry,
        lane,
        selection.model,
        input.gatewayRoutesHydrated,
        input.isModelInRegistry,
        input.codexAccountModels,
      );
      if (!runtime.runnable) continue;
      const lastKnown =
        lane === input.lastResolvedLane && available === undefined;
      const policyFallback =
        preferredHadNoDispatchableModel && lane !== preferredLane;
      return {
        outcome: 'resolved',
        lane,
        selection,
        provisional:
          available === undefined ||
          allowed === undefined ||
          runtime.provisional,
        reason:
          lane === 'ollama'
            ? ollamaOnly
              ? 'ollama-only'
              : 'pinned'
            : lastKnown
              ? 'last-known-lane'
              : policyFallback
                ? 'policy-fallback'
                : lane,
        ...(lane === 'ai-credits' && personalGateway
          ? { personalGateway }
          : {}),
      };
    }
    if (lane === preferredLane) preferredHadNoDispatchableModel = true;
  }

  const policyAllowedLanes = baseOrder.filter((lane) =>
    laneCandidates(
      registry,
      lane,
      input.defaults,
      input.preferredProvider,
      creditsCandidates,
      input.creditsCandidates !== undefined,
      input.guestPrincipal === true,
      input.clampThinkingLevel,
      input.orgGateway,
      personalGateway,
    ).some((selection) => {
      if (input.isModelAllowed(selection.model) === false) return false;
      return runnableOnLane(
        registry,
        lane,
        selection.model,
        input.gatewayRoutesHydrated,
        input.isModelInRegistry,
        input.codexAccountModels,
      ).runnable;
    }),
  );
  const lanesNeeded = policyAllowedLanes.filter(
    (lane) =>
      laneAvailability(
        lane,
        input.availability,
        ollamaLaneOpen,
        input.orgGateway,
        personalGateway,
      ) === false,
  );
  const hasConfirmedAvailableLane = baseOrder.some(
    (lane) =>
      laneAvailability(
        lane,
        input.availability,
        ollamaLaneOpen,
        input.orgGateway,
        personalGateway,
      ) === true,
  );
  const missing =
    policyAllowedLanes.length === 0
      ? hasConfirmedAvailableLane
        ? 'policy-allowance'
        : 'both'
      : lanesNeeded.length > 0
        ? 'billing-lane'
        : hasConfirmedAvailableLane
          ? 'policy-allowance'
          : 'both';
  return {
    outcome: 'no-dispatchable-model',
    missing,
    lanesNeeded,
    hasPolicyAllowedLane: policyAllowedLanes.length > 0,
  };
}

export interface LaneSubstitutionCatalog<P extends string = AgentProviderType> {
  modelSource(model: ChatModel): string | undefined;
  providerForModel(model: ChatModel): P | undefined;
}

export function laneSubstitutedProvider<P extends string>(
  input: {
    explicitModel: ChatModel | undefined;
    requestedProviderType: P | undefined;
    selectedModel: ChatModel | undefined;
  },
  catalog: LaneSubstitutionCatalog<P>,
): P | undefined {
  if (input.explicitModel !== undefined) return undefined;
  if (input.requestedProviderType === undefined) return undefined;
  if (input.selectedModel === undefined) return undefined;
  const source = catalog.modelSource(input.selectedModel);
  if (source !== 'claude-managed' && source !== 'codex-managed')
    return undefined;
  const actual = catalog.providerForModel(input.selectedModel);
  return actual === input.requestedProviderType ? undefined : actual;
}
