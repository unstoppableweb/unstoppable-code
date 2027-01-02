import {
  ANTIGRAVITY_DEFAULT_WRITE_APPROVAL_VERIFIED,
  botStartThinkingLevel,
  CREDITS_LANE_DEFAULT_CANDIDATES,
  isCodexModelAvailableToAccount,
  listCreditsLaneModels,
  personalGatewayEquivalentModel,
  repairLaneDefaults,
  resolveDefaultModelLane,
  selectableOllamaModels,
  type BillingLane,
  type DefaultModelLaneResolution,
  type EnforcedOrgGatewayLane,
  type PersonalGatewayLane,
} from '@canopy/desktop-shared/lib/default-model-lane';
import {
  AI_GATEWAY_MODELS,
  ANTIGRAVITY_MODELS,
  APP_ADVISOR_PROJECT_ID,
  CLAUDE_MODELS,
  CODEX_ACCOUNT_MODELS,
  CODEX_MODELS,
  DEFAULT_APP_ADVISOR_MODEL,
  OLLAMA_MODELS,
  PIPELINE_EDITOR_PROJECT_ID,
  clampThinkingLevelForModel,
  hasHydratedGatewayCatalog,
  hasHydratedModelRegistry,
  getExecutionHarnessForModel,
  getProviderForModel,
  isAgentModel,
  isInheritingAgentModel,
  isSelectableOllamaModel,
  resolveKnownModel,
  type AgentProviderType,
  type AiCreditsRoutingMode,
  type ChatModel,
  type ModelDefaultsByProvider,
  type PreferencesData,
  type ProviderModelSelection,
} from '@canopy/desktop-shared/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { aiCreditsOutrankAccountProxy } from '@canopy/desktop-shared/lib/account-proxy';
import { loadCanopyCloudAccount } from './canopy-cloud-account-store';
import {
  modelLibraryAccountKey,
  readRetainedModelLibraryAccess,
} from '../canopy-cloud/model-library-access';
import {
  isGatewayOnlyModel,
  isGatewayRoutableModel,
  resolveGatewayModelEntry,
  resolveOrgGatewayOrganizationId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { hasUsableModelGatewayCredentialInCustody } from '../canopy-runtime/model-gateway-custody-callers';
import {
  isModelExcludedByGatewayRequirement,
  listOrgGatewayModelsForOrganization,
  listPersonalGatewayDefaultModels,
  soleEnforcingOrganizationId,
} from '@canopy/desktop-shared/lib/org-model-gateway';
import {
  isProviderNativelyAuthenticatedForRouting,
  peekFreshProviderNativeAuthAvailability,
  peekClaudeAuthInconclusiveWithoutSignIn,
  peekProviderNativeAuthAvailability,
} from '../auth/provider-auth-state';
import {
  getAiCreditsRoutingContextWithStatus,
  hasUserSuppliedProviderCredential,
  resolveAiCreditsRoutingActivation,
} from '../agents/ai-credits-routing';
import {
  resolveInvocationWorkOwner,
  resolveNavigationWorkOwner,
  resolveSessionWorkOwner,
  type WorkOwnerSession,
} from '../agents/work-owner';
import {
  isModelBlockedByCurrentPolicy,
  isModelBlockedByStoredPolicy,
  isOrgModelPolicyActiveForStoredAccount,
  isStoredModelPolicyReadDegraded,
} from './model-policy-state';
import {
  getCurrentModelGatewayIndex,
  getModelGatewayRequirementForOwner,
} from './model-gateway-state';
import { previewAccountProxySessionRoute } from '../account-proxy/routing';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { getOllamaService } from '../ollama';
import {
  decideBotStartModel,
  readModelDefaults,
  readSeededDefaultBotSelection,
  seedDefaultBotModelPreferences,
} from '@canopy/core-runtime/node/preferences/domain';
import {
  readPreferencesFile,
  updatePreferencesFile,
} from './preferences-store';
import {
  peekCodexAccountModelIds,
  readCodexSpeedCatalog,
} from '../model-routing/codex-account-models';

export class NoDispatchableModelError extends Error {
  readonly missing: string;

  constructor(missing: string) {
    super(`No dispatchable model is available (${missing}).`);
    this.name = 'NoDispatchableModelError';
    this.missing = missing;
  }
}

export interface ResolveDefaultModelLaneForPreferencesInput {
  defaults: ModelDefaultsByProvider;
  preferredProvider: AgentProviderType;
  lastResolvedLane: BillingLane | undefined;
  ollamaPinned: boolean;
  creditsCandidates?: readonly ChatModel[];
  helperRoutingMode?: AiCreditsRoutingMode;
  stampProjection?: boolean;
  persistScope?: 'chat' | 'worktree';
  storedLanes?: readonly BillingLane[];
  workspaceId?: string;
  workOwnerSession?: WorkOwnerSession;
  workOwner?: WorkOwner;
  allowAccountProxyRepair?: boolean;
  accountProxyReadiness?: AccountProxyReadiness;
}

export interface AccountProxyReadiness {
  readonly claude: boolean;
  readonly codex: boolean;
}

export interface LaneCredentialScope {
  workspaceId: string | null;
  workOwnerSession?: WorkOwnerSession;
  workOwner?: WorkOwner;
}

function credentialScopeFields(scope: LaneCredentialScope): {
  workspaceId?: string;
  workOwnerSession?: WorkOwnerSession;
  workOwner?: WorkOwner;
} {
  return {
    ...(scope.workspaceId !== null ? { workspaceId: scope.workspaceId } : {}),
    ...(scope.workOwnerSession
      ? { workOwnerSession: scope.workOwnerSession }
      : {}),
    ...(scope.workOwner ? { workOwner: scope.workOwner } : {}),
  };
}

async function resolveLaneWorkOwner(
  input: Pick<
    ResolveDefaultModelLaneForPreferencesInput,
    'workspaceId' | 'workOwnerSession' | 'workOwner'
  >,
): Promise<WorkOwner | undefined> {
  if (input.workOwner) return input.workOwner;
  if (input.workOwnerSession) {
    const sessionOwner = await resolveSessionWorkOwner(input.workOwnerSession);
    if (sessionOwner) return sessionOwner;
  }
  if (input.workspaceId !== undefined) {
    const workspaceOwner = await resolveInvocationWorkOwner({
      projectId: input.workspaceId,
    });
    if (workspaceOwner) return workspaceOwner;
  }
  return resolveNavigationWorkOwner();
}

let lastProjectedDefaultModel: ChatModel | undefined;
const pendingResolvedLanes = new Map<'chat' | 'worktree', BillingLane>();
const pendingClearedLanes = new Set<BillingLane>();
let pendingMostRecentLane: BillingLane | undefined;
let nextLaneWriteVersion = 0;
const committedScopeLaneVersion: Record<'chat' | 'worktree', number> = {
  chat: 0,
  worktree: 0,
};
let committedScalarLaneVersion = 0;
const clearedLaneVersion = new Map<BillingLane, number>();
let resolvedLanePersistenceTimer: ReturnType<typeof setTimeout> | undefined;
let pendingLanePersistenceSinceMs: number | undefined;

const RESOLVED_LANE_PERSIST_DEBOUNCE_MS = 500;
const RESOLVED_LANE_PERSIST_MAX_WAIT_MS = 3_000;

function flushResolvedLanePersistence(): void {
  resolvedLanePersistenceTimer = undefined;
  pendingLanePersistenceSinceMs = undefined;
  const lanes = new Map(pendingResolvedLanes);
  const cleared = new Set(pendingClearedLanes);
  const mostRecent = pendingMostRecentLane;
  pendingResolvedLanes.clear();
  pendingClearedLanes.clear();
  pendingMostRecentLane = undefined;
  if (lanes.size === 0 && cleared.size === 0) return;
  void updatePreferencesFile((preferences) => {
    const current = preferences.lastResolvedDefaultLaneByScope ?? {};
    const keep = (lane: BillingLane | undefined): BillingLane | undefined =>
      lane && cleared.has(lane) ? undefined : lane;
    const chat = lanes.get('chat') ?? keep(current.chat);
    const worktree = lanes.get('worktree') ?? keep(current.worktree);
    const next = {
      ...(chat ? { chat } : {}),
      ...(worktree ? { worktree } : {}),
    };
    const scalar = mostRecent ?? keep(preferences.lastResolvedDefaultLane);
    if (
      next.chat === current.chat &&
      next.worktree === current.worktree &&
      preferences.lastResolvedDefaultLane === scalar
    ) {
      return {};
    }
    return {
      lastResolvedDefaultLaneByScope: next,
      lastResolvedDefaultLane: scalar,
    };
  }).catch(() => undefined);
}

function scheduleResolvedLanePersistence(): void {
  const now = Date.now();
  pendingLanePersistenceSinceMs ??= now;
  if (resolvedLanePersistenceTimer) {
    if (
      now - pendingLanePersistenceSinceMs >=
      RESOLVED_LANE_PERSIST_MAX_WAIT_MS
    ) {
      return;
    }
    clearTimeout(resolvedLanePersistenceTimer);
  }
  resolvedLanePersistenceTimer = setTimeout(
    flushResolvedLanePersistence,
    RESOLVED_LANE_PERSIST_DEBOUNCE_MS,
  );
}

function persistResolvedLaneDebounced(
  scope: 'chat' | 'worktree',
  lane: BillingLane,
): void {
  const version = ++nextLaneWriteVersion;
  committedScopeLaneVersion[scope] = version;
  committedScalarLaneVersion = version;
  pendingResolvedLanes.set(scope, lane);
  pendingClearedLanes.delete(lane);
  pendingMostRecentLane = lane;
  scheduleResolvedLanePersistence();
}

export function captureDeferredDefaultLaneVersion(): number {
  return ++nextLaneWriteVersion;
}

export function rememberResolvedDefaultLane(
  scope: 'chat' | 'worktree',
  lane: BillingLane,
  version: number,
): void {
  if (version <= (clearedLaneVersion.get(lane) ?? 0)) return;
  const applyScope = version > committedScopeLaneVersion[scope];
  const applyScalar = version > committedScalarLaneVersion;
  if (!applyScope && !applyScalar) return;
  if (applyScope) {
    committedScopeLaneVersion[scope] = version;
    pendingResolvedLanes.set(scope, lane);
  }
  if (applyScalar) {
    committedScalarLaneVersion = version;
    pendingMostRecentLane = lane;
  }
  pendingClearedLanes.delete(lane);
  scheduleResolvedLanePersistence();
}

function clearStoredLaneDebounced(lane: BillingLane): void {
  if (pendingMostRecentLane === lane) return;
  let pendingWritesLane = false;
  pendingResolvedLanes.forEach((pending) => {
    if (pending === lane) pendingWritesLane = true;
  });
  if (pendingWritesLane) return;
  clearedLaneVersion.set(lane, ++nextLaneWriteVersion);
  pendingClearedLanes.add(lane);
  scheduleResolvedLanePersistence();
}

export function getLastProjectedDefaultModel(): ChatModel | undefined {
  return lastProjectedDefaultModel;
}

function isModelRunnableOnLane(lane: BillingLane, model: ChatModel): boolean {
  if (resolveKnownModel(model) === undefined) return false;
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

function preferredGatewayModels(
  models: readonly ChatModel[],
  candidates: readonly ChatModel[] | undefined,
): readonly ChatModel[] {
  if (!candidates) return models;
  const preferred = new Set<ChatModel>();
  for (const candidate of candidates) {
    const model = personalGatewayEquivalentModel(candidate, { models });
    if (model) preferred.add(model);
  }
  for (const model of models) preferred.add(model);
  return [...preferred];
}

export async function resolveDefaultModelLaneForPreferences(
  input: ResolveDefaultModelLaneForPreferencesInput,
): Promise<DefaultModelLaneResolution> {
  const ownerPromise = resolveLaneWorkOwner(input);
  const bypassProxy = aiCreditsOutrankAccountProxy({
    chatChoseAiCredits: false,
    routingMode: input.helperRoutingMode ?? null,
  });
  const proxyReadiness = bypassProxy
    ? { claude: false, codex: false }
    : input.accountProxyReadiness;
  const [
    owner,
    credits,
    policyActive,
    gatewayRequirement,
    account,
    claudeAccountProxyReady,
    codexAccountProxyReady,
  ] = await Promise.all([
    ownerPromise,
    ownerPromise.then((owner) =>
      getAiCreditsRoutingContextWithStatus({ owner }),
    ),
    ownerPromise.then((owner) => isOrgModelPolicyActiveForStoredAccount(owner)),
    ownerPromise.then((owner) =>
      getModelGatewayRequirementForOwner(
        owner,
        'resolveDefaultModelLaneForPreferences',
      ),
    ),
    loadCanopyCloudAccount().catch(() => null),
    proxyReadiness
      ? proxyReadiness.claude
      : previewAccountProxySessionRoute(
          {
            harness: 'claude',
            model: undefined,
            resolveWorkOwner: () => ownerPromise,
          },
          false,
          input.allowAccountProxyRepair === false
            ? { allowRepair: false }
            : undefined,
        ),
    proxyReadiness
      ? proxyReadiness.codex
      : previewAccountProxySessionRoute(
          {
            harness: 'codex',
            model: undefined,
            resolveWorkOwner: () => ownerPromise,
          },
          false,
          input.allowAccountProxyRepair === false
            ? { allowRepair: false }
            : undefined,
        ),
  ]);
  if (input.helperRoutingMode && gatewayRequirement.kind === 'blocked') {
    throw new Error('Couldn’t load AI gateway settings.');
  }
  const guestPrincipal =
    isGuestAccount(account) ||
    (owner !== undefined &&
      readRetainedModelLibraryAccess(
        modelLibraryAccountKey(account),
        owner.kind === 'organization' ? owner : undefined,
      ) === 'needs_purchase');
  const creditsContext = credits.context;
  const creditsReadDegraded = credits.degraded;
  const orgGatewayExcluded = (model: ChatModel): boolean =>
    isModelExcludedByGatewayRequirement(
      model,
      gatewayRequirement,
      owner,
      account?.personalOrganizationId,
    );
  const enforcedGatewayOrganizationId = owner
    ? soleEnforcingOrganizationId(gatewayRequirement)
    : undefined;
  const orgGateway: EnforcedOrgGatewayLane | undefined =
    enforcedGatewayOrganizationId
      ? {
          enforced: true,
          models: preferredGatewayModels(
            listOrgGatewayModelsForOrganization(
              AI_GATEWAY_MODELS,
              enforcedGatewayOrganizationId,
            ),
            input.helperRoutingMode ? input.creditsCandidates : undefined,
          ),
        }
      : undefined;
  const personalGatewayModels = listPersonalGatewayDefaultModels(
    getCurrentModelGatewayIndex(),
    AI_GATEWAY_MODELS,
  ).filter((model) => !orgGatewayExcluded(model));
  const personalGateway: PersonalGatewayLane | undefined =
    personalGatewayModels.length > 0
      ? { models: personalGatewayModels }
      : undefined;

  const installedOllama = input.helperRoutingMode
    ? []
    : getOllamaService().peekInstalledModels();
  const readyOllamaModels =
    installedOllama === undefined
      ? undefined
      : selectableOllamaModels(
          installedOllama,
          (model) => resolveKnownModel(model) !== undefined,
        );
  const ollamaReady =
    readyOllamaModels === undefined ? undefined : readyOllamaModels.length > 0;
  const firstReadyOllama = input.ollamaPinned
    ? undefined
    : readyOllamaModels?.[0];
  const antigravity =
    ANTIGRAVITY_DEFAULT_WRITE_APPROVAL_VERIFIED &&
    input.preferredProvider === 'antigravity' &&
    !input.creditsCandidates &&
    !isBotProjectId(input.workspaceId ?? '') &&
    input.workspaceId !== PIPELINE_EDITOR_PROJECT_ID &&
    input.defaults.antigravity &&
    (await (
      await import('../antigravity/models')
    ).resolveCurrentAntigravityDefaultAvailability())
      ? input.defaults.antigravity
      : null;
  const candidateModels = new Set<ChatModel>([
    ...(antigravity ? [antigravity.model] : []),
    input.defaults.claude.model,
    input.defaults.codex.model,
    ...(input.defaults.ollama ? [input.defaults.ollama.model] : []),
    ...(firstReadyOllama ? [firstReadyOllama] : []),
    ...(input.defaults.aiCredits ? [input.defaults.aiCredits.model] : []),
    ...(input.creditsCandidates ?? CREDITS_LANE_DEFAULT_CANDIDATES),
    ...(input.helperRoutingMode && orgGateway ? orgGateway.models : []),
    ...personalGatewayModels,
  ]);
  const policyByModel = new Map<ChatModel, boolean | undefined>();
  if (!policyActive) {
    candidateModels.forEach((model) => policyByModel.set(model, true));
  } else if (isStoredModelPolicyReadDegraded()) {
    candidateModels.forEach((model) => policyByModel.set(model, undefined));
  } else {
    await Promise.all(
      Array.from(candidateModels, async (model) => {
        const blocked = await isModelBlockedByStoredPolicy(model, owner);
        policyByModel.set(
          model,
          isStoredModelPolicyReadDegraded() ? undefined : !blocked,
        );
      }),
    );
  }
  candidateModels.forEach((model) => {
    if (orgGatewayExcluded(model)) policyByModel.set(model, false);
  });

  const policyDegraded = isStoredModelPolicyReadDegraded();
  const isPolicyBlockedForRepair = (model: ChatModel): boolean =>
    orgGatewayExcluded(model) ||
    (policyActive &&
      !policyDegraded &&
      isModelBlockedByCurrentPolicy(model, owner));
  const codexAccountModels = peekCodexAccountModelIds();
  const isRunnableOnLane = (lane: BillingLane, model: ChatModel): boolean =>
    isModelRunnableOnLane(lane, model) &&
    (lane !== 'codex-native' ||
      isCodexModelAvailableToAccount(model, codexAccountModels));
  const repairedDefaults = repairLaneDefaults(
    {
      claude: input.defaults.claude,
      codex: input.defaults.codex,
      ollama: input.defaults.ollama ?? null,
      aiCredits: input.defaults.aiCredits ?? null,
    },
    {
      laneCatalog: (lane) =>
        lane === 'claude-native'
          ? CLAUDE_MODELS
          : lane === 'codex-native'
            ? [...CODEX_MODELS, ...CODEX_ACCOUNT_MODELS]
            : lane === 'ollama'
              ? OLLAMA_MODELS
              : listCreditsLaneModels(),
      isPolicyBlocked: isPolicyBlockedForRepair,
      isModelInRegistry: (model) => resolveKnownModel(model) !== undefined,
      isLaneCatalogHydrated: (lane) =>
        lane === 'ai-credits'
          ? hasHydratedGatewayCatalog()
          : hasHydratedModelRegistry(),
      isRunnableOnLane,
      clampThinkingLevel: clampThinkingLevelForModel,
    },
  );
  for (const selection of [
    repairedDefaults.claude,
    repairedDefaults.codex,
    repairedDefaults.ollama,
    repairedDefaults.aiCredits,
  ]) {
    if (!selection || policyByModel.has(selection.model)) continue;
    policyByModel.set(
      selection.model,
      orgGatewayExcluded(selection.model)
        ? false
        : !policyActive
          ? true
          : policyDegraded
            ? undefined
            : !isModelBlockedByCurrentPolicy(selection.model, owner),
    );
  }

  const laneHasDispatchableDefault = (lane: BillingLane): boolean => {
    const selection =
      lane === 'claude-native'
        ? repairedDefaults.claude
        : lane === 'codex-native'
          ? repairedDefaults.codex
          : lane === 'ollama'
            ? repairedDefaults.ollama
            : repairedDefaults.aiCredits;
    if (!selection) return false;
    if (policyByModel.get(selection.model) === false) return false;
    return isRunnableOnLane(lane, selection.model);
  };
  const credentialCache = new Map<string, boolean>();
  const hasSuppliedCredential = (
    provider: 'claude' | 'codex',
    reach: 'scoped' | 'global',
  ): boolean => {
    const workspaceId = reach === 'scoped' ? input.workspaceId : undefined;
    const key = `${provider}:${workspaceId ?? ''}`;
    const cached = credentialCache.get(key);
    if (cached !== undefined) return cached;
    const value = hasUserSuppliedProviderCredential(provider, workspaceId);
    credentialCache.set(key, value);
    return value;
  };
  const creditsEligible =
    input.helperRoutingMode === 'off'
      ? false
      : creditsContext === null
        ? creditsReadDegraded
          ? undefined
          : false
        : creditsContext.creditsEligibilityKnown
          ? creditsContext.creditsEligible
          : undefined;
  const availableAuth = (provider: 'claude' | 'codex'): boolean | undefined => {
    const proxy =
      provider === 'claude' ? claudeAccountProxyReady : codexAccountProxyReady;
    if (input.helperRoutingMode === 'on-quota' && proxy) return true;
    if (
      input.helperRoutingMode !== undefined &&
      creditsEligible === true &&
      resolveAiCreditsRoutingActivation(
        undefined,
        provider,
        input.helperRoutingMode,
      ) !== null
    )
      return false;
    const probed = peekProviderNativeAuthAvailability()[provider];
    return probed === true || proxy || hasSuppliedCredential(provider, 'scoped')
      ? true
      : probed;
  };
  const preferredLane: BillingLane =
    input.preferredProvider === 'codex'
      ? 'codex-native'
      : input.preferredProvider === 'ollama'
        ? 'ollama'
        : 'claude-native';
  const baseLaneOrder: readonly BillingLane[] = [
    'claude-native',
    'codex-native',
    'ai-credits',
  ];
  const laneOrder: readonly BillingLane[] = input.ollamaPinned
    ? ['ollama', ...baseLaneOrder]
    : [
        ...(preferredLane === 'ollama' ? [] : [preferredLane]),
        ...baseLaneOrder.filter((lane) => lane !== preferredLane),
      ];
  const probedLanes = new Set<BillingLane>();
  const antigravityWins =
    antigravity !== null &&
    policyByModel.get(antigravity.model) === true &&
    isRunnableOnLane('antigravity-native', antigravity.model);
  for (const lane of antigravityWins ? [] : laneOrder) {
    if (lane === 'ollama') {
      if (input.ollamaPinned && laneHasDispatchableDefault('ollama')) break;
      continue;
    }
    if (lane === 'ai-credits') {
      break;
    }
    const provider = lane === 'claude-native' ? 'claude' : 'codex';
    probedLanes.add(lane);
    await isProviderNativelyAuthenticatedForRouting(
      provider,
      'default-model-lane',
    );
    if (availableAuth(provider) === true && laneHasDispatchableDefault(lane))
      break;
  }
  const claudeNativeAuth = availableAuth('claude');
  const codexNativeAuth = availableAuth('codex');
  if (
    probedLanes.has('codex-native') &&
    codexNativeAuth === true &&
    codexAccountModels === null
  ) {
    void readCodexSpeedCatalog();
  }

  const claudeNativeAuthInconclusive =
    claudeNativeAuth === undefined && peekClaudeAuthInconclusiveWithoutSignIn();
  const configuredOllama = repairedDefaults.ollama;
  const ollamaCandidate =
    firstReadyOllama !== undefined &&
    !(configuredOllama && readyOllamaModels?.includes(configuredOllama.model))
      ? {
          model: firstReadyOllama,
          thinkingLevel: clampThinkingLevelForModel('high', firstReadyOllama),
        }
      : configuredOllama;
  const resolution = resolveDefaultModelLane({
    availability: {
      claudeNativeAuth,
      ...(claudeNativeAuthInconclusive
        ? { claudeNativeAuthInconclusive: true }
        : {}),
      codexNativeAuth,
      antigravityNativeAuth: antigravityWins,
      creditsEligible,
    },
    defaults: { ...repairedDefaults, ollama: ollamaCandidate, antigravity },
    preferredProvider: input.preferredProvider,
    lastResolvedLane: input.lastResolvedLane,
    isModelAllowed: (model) => policyByModel.get(model),
    isModelInRegistry: (model) => resolveKnownModel(model) !== undefined,
    gatewayRoutesHydrated: hasHydratedGatewayCatalog(),
    ollamaPinned: input.ollamaPinned,
    ...(ollamaReady !== undefined ? { ollamaReady } : {}),
    codexAccountModels,
    ...(orgGateway ? { orgGateway } : {}),
    ...(personalGateway ? { personalGateway } : {}),
    guestPrincipal,
    clampThinkingLevel: clampThinkingLevelForModel,
    ...(input.creditsCandidates
      ? { creditsCandidates: input.creditsCandidates }
      : {}),
  });
  if (resolution.outcome === 'resolved') {
    if (input.stampProjection !== false && !input.creditsCandidates) {
      lastProjectedDefaultModel = resolution.selection.model;
    }
    if (!resolution.provisional && input.persistScope) {
      persistResolvedLaneDebounced(input.persistScope, resolution.lane);
    }
  } else if (input.stampProjection !== false && !input.creditsCandidates) {
    lastProjectedDefaultModel = undefined;
  }
  const storedLanes = input.storedLanes;
  if (storedLanes) {
    const freshAuth = peekFreshProviderNativeAuthAvailability();
    const laneConfirmedDead = (
      lane: 'claude-native' | 'codex-native',
      provider: 'claude' | 'codex',
      resolvedAuth: boolean | undefined,
    ): boolean => {
      if (resolvedAuth !== false) return false;
      if (hasSuppliedCredential(provider, 'global')) return false;
      return probedLanes.has(lane) || freshAuth[provider] === false;
    };
    if (
      laneConfirmedDead('claude-native', 'claude', claudeNativeAuth) &&
      storedLanes.includes('claude-native')
    ) {
      clearStoredLaneDebounced('claude-native');
    }
    if (
      laneConfirmedDead('codex-native', 'codex', codexNativeAuth) &&
      storedLanes.includes('codex-native')
    ) {
      clearStoredLaneDebounced('codex-native');
    }
  }
  return resolution;
}

export async function resolveConcreteModelDispatchability(
  model: ChatModel,
  credentialScope: LaneCredentialScope,
): Promise<'dispatchable' | 'no-billing-lane'> {
  return (await judgeConcreteModelBilling(model, credentialScope)).verdict;
}

export interface ConcreteModelCreditsRefusal {
  billingOwner?: WorkOwner;
  signInProvider?: 'claude' | 'codex' | 'either';
}

export async function judgeConcreteModelBilling(
  model: ChatModel,
  credentialScope: LaneCredentialScope,
): Promise<
  | { verdict: 'dispatchable' }
  | { verdict: 'no-billing-lane'; credits?: ConcreteModelCreditsRefusal }
> {
  const dispatchable = { verdict: 'dispatchable' } as const;
  const dead = { verdict: 'no-billing-lane' } as const;
  if (resolveKnownModel(model) === undefined) return dispatchable;
  if (isInheritingAgentModel(model)) {
    const { resolveAgentDestinationDefaultModel } =
      await import('../agents/agent-default-model');
    let pinned: ChatModel;
    try {
      pinned = await resolveAgentDestinationDefaultModel(
        credentialScope.workspaceId ?? undefined,
      );
    } catch (error) {
      return error instanceof NoDispatchableModelError ? dead : dispatchable;
    }
    return isAgentModel(pinned)
      ? dispatchable
      : judgeConcreteModelBilling(pinned, credentialScope);
  }
  if (isSelectableOllamaModel(model)) return dispatchable;
  if (
    getExecutionHarnessForModel(model) === 'cursor' ||
    getExecutionHarnessForModel(model) === 'copilot' ||
    getExecutionHarnessForModel(model) === 'antigravity' ||
    getExecutionHarnessForModel(model) === 'opencode'
  )
    return dispatchable;
  const gatewayOrganizationId = resolveOrgGatewayOrganizationId(model);
  if (
    gatewayOrganizationId !== undefined &&
    (await hasUsableModelGatewayCredentialInCustody(
      gatewayOrganizationId,
      undefined,
      resolveGatewayModelEntry(model)?.aiGatewayId,
    ).catch(() => false))
  )
    return dispatchable;
  let signInProvider: 'claude' | 'codex' | undefined;
  if (!isGatewayOnlyModel(model)) {
    const provider =
      getExecutionHarnessForModel(model) === 'codex' ? 'codex' : 'claude';
    await isProviderNativelyAuthenticatedForRouting(
      provider,
      'default-model-lane',
    );
    const probed = peekProviderNativeAuthAvailability()[provider];
    const nativeAuth =
      probed === true ||
      hasUserSuppliedProviderCredential(
        provider,
        credentialScope.workspaceId ?? undefined,
      )
        ? true
        : probed;
    if (nativeAuth !== false) return dispatchable;
    if (
      await previewAccountProxySessionRoute({
        harness: provider,
        model,
        resolveWorkOwner: () =>
          resolveLaneWorkOwner(credentialScopeFields(credentialScope)),
      })
    )
      return dispatchable;
    signInProvider = provider;
  }
  if (hasHydratedGatewayCatalog() && !isGatewayRoutableModel(model)) {
    return dead;
  }
  const owner = await resolveLaneWorkOwner(
    credentialScopeFields(credentialScope),
  );
  const credits = await getAiCreditsRoutingContextWithStatus({ owner });
  const creditsContext = credits.context;
  if (creditsContext === null) {
    return credits.degraded ? dispatchable : dead;
  }
  if (!creditsContext.creditsEligibilityKnown) return dispatchable;
  if (creditsContext.creditsEligible) return dispatchable;
  return {
    ...dead,
    credits: {
      ...(owner === undefined ? {} : { billingOwner: owner }),
      ...(signInProvider === undefined ? {} : { signInProvider }),
    },
  };
}

export async function confirmDefaultLaneCreditsRefusal(
  workspaceId: string,
  signInProvider?: 'claude' | 'codex' | 'either',
  workOwner?: WorkOwner,
): Promise<ConcreteModelCreditsRefusal | undefined> {
  const owner = await resolveLaneWorkOwner({ workspaceId, workOwner });
  const { context } = await getAiCreditsRoutingContextWithStatus({ owner });
  if (
    context === null ||
    !context.creditsEligibilityKnown ||
    context.creditsEligible
  )
    return undefined;
  return {
    ...(owner === undefined ? {} : { billingOwner: owner }),
    ...(signInProvider === undefined ? {} : { signInProvider }),
  };
}

export function approvalCompatibleDefaultProvider(
  preferences: PreferencesData,
  scope: 'chat' | 'worktree',
): 'claude' | undefined {
  const preferred =
    scope === 'chat'
      ? preferences.defaultChatProvider
      : preferences.defaultWorktreeProvider;
  return preferred === 'antigravity' ? 'claude' : undefined;
}

export async function resolveLaneAwareDefaultSelection(
  preferences: PreferencesData,
  scope: 'chat' | 'worktree',
  credentialScope: LaneCredentialScope,
  preferredProvider?: AgentProviderType,
  creditsCandidates?: readonly ChatModel[],
  stampProjection?: boolean,
  persistLane = true,
  accountProxyReadiness?: AccountProxyReadiness,
): Promise<DefaultModelLaneResolution> {
  const { byProvider: defaults, provider: scopeProvider } = readModelDefaults(
    preferences,
    scope,
  );
  const preferred = preferredProvider ?? scopeProvider;
  const answersScopeDefault =
    persistLane &&
    !credentialScope.workOwner &&
    preferred === scopeProvider &&
    !creditsCandidates;
  const storedLanes = persistLane
    ? [
        preferences.lastResolvedDefaultLaneByScope?.chat,
        preferences.lastResolvedDefaultLaneByScope?.worktree,
        preferences.lastResolvedDefaultLane,
      ].filter((lane): lane is BillingLane => lane !== undefined)
    : [];
  return resolveDefaultModelLaneForPreferences({
    defaults,
    preferredProvider: preferred,
    ...(storedLanes.length > 0 ? { storedLanes } : {}),
    lastResolvedLane:
      preferences.lastResolvedDefaultLaneByScope?.[scope] ??
      preferences.lastResolvedDefaultLane,
    ollamaPinned: preferred === 'ollama',
    ...credentialScopeFields(credentialScope),
    ...(creditsCandidates ? { creditsCandidates } : {}),
    ...(stampProjection === false ? { stampProjection: false } : {}),
    ...(answersScopeDefault ? { persistScope: scope } : {}),
    ...(!persistLane ? { allowAccountProxyRepair: false } : {}),
    ...(accountProxyReadiness ? { accountProxyReadiness } : {}),
  });
}

export async function requireLaneAwareDefaultSelection(
  preferences: PreferencesData,
  scope: 'chat' | 'worktree',
  credentialScope: LaneCredentialScope,
  preferredProvider?: AgentProviderType,
  stampProjection?: boolean,
  persistLane?: boolean,
): Promise<ProviderModelSelection> {
  const resolution = await resolveLaneAwareDefaultSelection(
    preferences,
    scope,
    credentialScope,
    preferredProvider,
    undefined,
    stampProjection,
    persistLane,
  );
  if (resolution.outcome === 'no-dispatchable-model') {
    throw new NoDispatchableModelError(resolution.missing);
  }
  return resolution.selection;
}

export async function resolveAppAdvisorDefaultModel(
  preferences: PreferencesData,
  persistLane?: boolean,
): Promise<ChatModel> {
  return resolveBotStartModel(
    preferences,
    preferences.appAdvisorModel ?? DEFAULT_APP_ADVISOR_MODEL,
    APP_ADVISOR_PROJECT_ID,
    persistLane,
  );
}

async function resolveBotStartModel(
  preferences: PreferencesData,
  configured: ChatModel,
  workspaceId: string,
  persistLane?: boolean,
): Promise<ChatModel> {
  const builtInProvider = getProviderForModel(configured);
  return decideBotStartModel(configured, {
    builtInProvider,
    nativeAuth:
      builtInProvider === 'claude' || builtInProvider === 'codex'
        ? peekProviderNativeAuthAvailability()[builtInProvider]
        : undefined,
    agent: isAgentModel(configured),
    gatewayOnly: isGatewayOnlyModel(configured),
    organizationRoute:
      resolveOrgGatewayOrganizationId(configured) !== undefined,
    unbillable: async () =>
      (await resolveConcreteModelDispatchability(configured, {
        workspaceId,
      })) === 'no-billing-lane',
    hasPersonalGateway: () =>
      listPersonalGatewayDefaultModels(
        getCurrentModelGatewayIndex(),
        AI_GATEWAY_MODELS,
      ).length > 0,
    resolve: () =>
      resolveLaneAwareDefaultSelection(
        preferences,
        'chat',
        { workspaceId },
        undefined,
        undefined,
        false,
        persistLane,
      ),
    allowed: (model) => !isModelBlockedByCurrentPolicy(model),
    runnable: isModelRunnableOnLane,
    equivalent: personalGatewayEquivalentModel,
  });
}

let defaultBotSeedInFlight: Promise<PreferencesData> | undefined;

function seedDefaultBotModelOnce(): Promise<PreferencesData> {
  defaultBotSeedInFlight ??= updatePreferencesFile((latest) =>
    seedDefaultBotModelPreferences(latest),
  ).finally(() => {
    defaultBotSeedInFlight = undefined;
  });
  return defaultBotSeedInFlight;
}

export async function resolveDefaultBotModelSelection(
  preferences: PreferencesData,
  options: {
    readonly botsEnabled: boolean;
    readonly projectId: string;
    readonly persistLane?: boolean;
  },
): Promise<ProviderModelSelection> {
  const legacy = async (): Promise<ProviderModelSelection> =>
    withStartThinkingLevel(
      {
        model: preferences.appAdvisorModel ?? DEFAULT_APP_ADVISOR_MODEL,
        thinkingLevel: preferences.appAdvisorThinkingLevel,
      },
      await resolveAppAdvisorDefaultModel(preferences, options.persistLane),
    );
  if (!options.botsEnabled) return legacy();
  let current = preferences;
  if (seedDefaultBotModelPreferences(preferences) !== null) {
    try {
      await seedDefaultBotModelOnce();
      current = await readPreferencesFile();
    } catch {
      return legacy();
    }
  }
  const selection = readSeededDefaultBotSelection(current);
  if (selection === undefined) return legacy();
  return withStartThinkingLevel(
    selection,
    await resolveBotStartModel(
      current,
      selection.model,
      options.projectId,
      options.projectId === APP_ADVISOR_PROJECT_ID
        ? options.persistLane
        : false,
    ),
    current.defaultBotModelByProvider,
  );
}

function withStartThinkingLevel(
  configured: ProviderModelSelection,
  model: ChatModel,
  savedForBots?: ModelDefaultsByProvider,
): ProviderModelSelection {
  return {
    model,
    thinkingLevel: botStartThinkingLevel(configured, model, savedForBots),
  };
}

export async function resolveOptionalLaneAwareDefaultSelection(
  preferences: PreferencesData,
  scope: 'chat' | 'worktree',
  credentialScope: LaneCredentialScope,
  preferredProvider?: AgentProviderType,
): Promise<{
  selection: ProviderModelSelection | undefined;
  requireModel: () => ProviderModelSelection;
}> {
  const resolution = await resolveLaneAwareDefaultSelection(
    preferences,
    scope,
    credentialScope,
    preferredProvider,
  );
  const selection =
    resolution.outcome === 'resolved' ? resolution.selection : undefined;
  return {
    selection,
    requireModel: (): ProviderModelSelection => {
      if (!selection) {
        throw new NoDispatchableModelError(
          resolution.outcome === 'no-dispatchable-model'
            ? resolution.missing
            : 'unknown',
        );
      }
      return selection;
    },
  };
}
