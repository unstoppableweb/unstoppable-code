// Provider/model/interface-mode defaults resolution against chat state.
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
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '../featureFlagsStore';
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

/**
 * The configured model and thinking level a new chat in a Bot home (the
 * default Bot or a custom Bot) starts from, before lane repair: the Default
 * Bot model while the `bots` Labs experiment is on (BOTS-26), otherwise the
 * Orchestrator's model. Every renderer path that seeds a new Bot chat reads
 * this, and main's `resolveBotChatStartSelection` answers the same for a
 * request that names no model. Bots read fresh from the Labs snapshot.
 */
export function configuredBotStartSelection(
  defaults: Pick<
    NonNullable<ChatState['modelDefaults']>,
    | 'appAdvisorModel'
    | 'appAdvisorThinkingLevel'
    | 'defaultBotProvider'
    | 'defaultBotModelByProvider'
  > | null,
): { model: ChatModel; thinkingLevel: ThinkingLevel } {
  const orchestrator = {
    model: defaults?.appAdvisorModel ?? DEFAULT_APP_ADVISOR_MODEL,
    thinkingLevel: defaults?.appAdvisorThinkingLevel ?? 'high',
  };
  const botsEnabled = isLabsExperimentEnabled(
    useLabsExperimentsStore.getState().snapshot,
    BOTS_EXPERIMENT_ID,
  );
  if (!botsEnabled || !defaults) return orchestrator;
  return readDefaultBotModel({
    defaultBotProvider: defaults.defaultBotProvider,
    defaultBotModelByProvider: defaults.defaultBotModelByProvider,
    appAdvisorModel: orchestrator.model,
    appAdvisorThinkingLevel: orchestrator.thinkingLevel,
  });
}

function antigravityDefaultAvailable(): boolean {
  return (
    ANTIGRAVITY_MODELS.length > 0 &&
    useFeatureFlagsStore
      .getState()
      .isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarness.key)
  );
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
    antigravityDefaultScope(projectId, defaults) !== undefined &&
    useFeatureFlagsStore
      .getState()
      .isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarness.key)
  );
}

/**
 * Tri-state policy predicate over the renderer's cached policy snapshot.
 *
 * Before the first account read the snapshot is an empty set, which is
 * indistinguishable from "no policy at all" — so everything is UNKNOWN until
 * hydration, not silently allowed.
 */
function isModelAllowedTriState(model: ChatModel): boolean | undefined {
  // Enforcement is a CONFIRMED exclusion the moment it is known, and it does
  // not depend on the policy snapshot, so it answers ahead of the hydration
  // gate below.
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

/**
 * Whether a model can actually run on a lane.
 *
 * Gateway routability, not harness identity, is the credits-lane contract:
 * `getExecutionHarnessForModel('deepseek-v4-pro')` is `'codex'`, so a harness
 * check would happily accept a gateway-only model into the native Codex lane.
 */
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
  // Fail OPEN only while the gateway catalog is genuinely COLD.
  //
  // `hasGatewayModelRoutes()` cannot express that: it also reads false for a
  // policy-filtered account that legitimately holds zero gateway routes
  // forever, and treating that settled state as "still loading" is what let an
  // org-disallowed gateway model stay provisionally runnable. The hydration
  // flag separates the two, so a filtered-empty catalog now answers an honest
  // `false` here instead of an indefinite fail-open.
  if (!hasHydratedGatewayCatalog()) return true;
  return isGatewayRoutableModel(model);
}

/**
 * {@link isModelRunnableOnLane}, also excluding a Codex model the signed-in
 * ChatGPT account cannot run (CAN-4716). Feeds the default repair and the
 * dispatchable walk only, never an explicit pick: an explicit pick still
 * sends, and the account model notice is its recovery. An unknown account
 * list filters nothing.
 */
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

/**
 * How the Ollama lane takes part in a fallback walk:
 * - `pinned`: the user's default provider is Ollama.
 * - `only`: the lane resolver confirmed every base lane unavailable and
 *   Ollama ready (`reason: 'ollama-only'`); the walk then covers only the
 *   installed models this app can select.
 * - `closed`: Ollama is never reached implicitly.
 */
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

/**
 * Lane precedence order used when walking the catalog for a fallback.
 * Ollama is included ONLY when explicitly pinned, or when the resolver made it
 * the only lane — reaching a local model through any other implicit fallback
 * contradicts the never-auto-select rule and silently substitutes local
 * inference for a policy-restricted user.
 */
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

/**
 * Excluded because the active owner's org routes everything through its own
 * gateway, or because the row is another organization's gateway model.
 *
 * Folded into the policy predicates rather than added as a branch beside them:
 * they are the hooks `repairLaneDefaults` / `resolveDefaultModelLane` already
 * consult, so one wiring here covers the composer seed, the fallback seed, and
 * the dead-end banner at once.
 */
function isOrgGatewayExcluded(model: ChatModel): boolean {
  return isRendererModelExcludedByGateway(model);
}

/** The enforced-gateway lane descriptor, or `undefined` when unenforced. */
function orgGatewayLane(): EnforcedOrgGatewayLane | undefined {
  if (!getRendererModelGatewayEnforced()) return undefined;
  return {
    enforced: true,
    models: listRendererEnforcedGatewayModels(AI_GATEWAY_MODELS),
  };
}

/**
 * The Personal gateway standing in for AI Credits (CAN-6444), or `undefined`
 * when credits may pay or no usable Personal gateway is saved. Mirrors the shared resolver's own rule so the fallback walk below agrees
 * with it; see `PersonalGatewayLane`.
 */
function personalGatewayCreditsLane(): PersonalGatewayLane | undefined {
  // The shared resolver's own rule, so the two can't disagree.
  const lane = { models: personalGatewayModels() };
  return personalGatewayStandsIn(getRendererBillingLaneAvailability(), lane)
    ? lane
    : undefined;
}

/**
 * The Personal gateway's models this computer can run, in default order:
 * only once it holds the gateway key (main adds them to the credits-lane
 * registry then). Organization work can't use Personal models; the
 * owner-scoped exclusion removes them there, exactly as main's resolver does.
 */
function personalGatewayModels(): readonly ChatModel[] {
  return listPersonalGatewayDefaultModels(
    getRendererModelGatewayIndex(),
    AI_GATEWAY_MODELS,
  ).filter((model) => !isOrgGatewayExcluded(model));
}

/**
 * Whether the next send would accept a gateway model: the same filters the
 * fallback walk applies, so a switch never offers a model the next send
 * would refuse.
 */
function sendableGatewayModelFilter(): (model: ChatModel) => boolean {
  const policy = getRendererModelPolicy();
  return (model) =>
    !isModelBlocked(model, policy) &&
    isModelRunnableForAccountOnLane('ai-credits', model);
}

/** The first of `models` the next send would accept. */
function firstSendableGatewayModel(
  models: readonly ChatModel[] | undefined,
): ChatModel | undefined {
  return models?.find(sendableGatewayModelFilter());
}

/**
 * The Personal gateway model a new chat would default to while it stands in
 * for AI Credits, for the composer's one-click switch away from a model this
 * account can't bill (CAN-6444).
 */
export function firstPersonalGatewayDefaultModel(): ChatModel | undefined {
  return firstSendableGatewayModel(personalGatewayCreditsLane()?.models);
}

/**
 * The Personal gateway's route for `model` while it stands in for AI Credits,
 * with the gateway's name: a built-in default with no sign-in still runs, on
 * the user's own gateway, as the same model.
 */
export function personalGatewayRouteFor(
  model: ChatModel,
  options: { readonly allowVariantFallback?: boolean } = {},
): { readonly model: ChatModel; readonly gatewayName: string } | undefined {
  // Only models the next send would accept (policy, runnable), as the
  // composer's switch offers, so no surface offers a copy the send refuses.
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

/** Whether a Personal gateway is standing in for AI Credits right now. */
export function isPersonalGatewayStandingIn(): boolean {
  return personalGatewayCreditsLane() !== undefined;
}

/** The provider-choice list's AI gateway row, as this computer sees it. */
export interface PersonalGatewaySwitch {
  /**
   * This computer holds the gateway key: main lists the gateway's models
   * only then, so a listed model means the key is here.
   */
  readonly keyHeld: boolean;
  /** The model a switch continues on, when the next send would accept one. */
  readonly model?: ChatModel;
  /** Why a gateway with its key here still has no model to continue on. */
  readonly unavailableReason?: string;
}

/**
 * The Personal gateway model the provider-choice list's AI gateway row
 * continues on, whether or not AI Credits are available: the same default
 * order and send filters, without the stand-in-for-credits condition. Keeps
 * "the key is here" apart from "a model is sendable", so a set-up gateway
 * with no sendable model explains why instead of offering setup again.
 */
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

/**
 * Every Personal gateway model the provider-choice list could dispatch, in
 * default order, under the same filters as {@link personalGatewaySwitch}:
 * its first entry is that switch's `model`. Empty when the key isn't here.
 * Separate from the switch, and computed only on demand, because a gateway
 * catalog can hold hundreds of models and only the model matcher needs them.
 */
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

/**
 * A subscription's own models the provider-choice list could dispatch on its
 * native lane: allowed by policy and runnable for this account, in catalog
 * order. Computed only on demand, for the model matcher.
 */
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

/**
 * The catalog the fallback walk uses for a lane. While a Personal gateway
 * stands in for credits, the credits lane walks only its models: a hosted
 * credits model would bill credits the account doesn't have.
 */
function walkCatalog(lane: BillingLane): readonly ChatModel[] {
  if (lane !== 'ai-credits') return laneCatalog(lane);
  return personalGatewayCreditsLane()?.models ?? laneCatalog(lane);
}

function laneCatalog(lane: BillingLane): readonly ChatModel[] {
  if (lane === 'claude-native') return CLAUDE_MODELS;
  // Catalog order first, then the account's own models (its default first),
  // matching main's resolver.
  if (lane === 'codex-native')
    return [...CODEX_MODELS, ...CODEX_ACCOUNT_MODELS];
  if (lane === 'ollama') return OLLAMA_MODELS;
  if (lane === 'antigravity-native') return ANTIGRAVITY_MODELS;
  // API-only entries first, then hosted-routable Claude and Codex models, so
  // repair prefers an API-only model and falls back to a native one on
  // credits only when none is usable (CAN-7996). Own-gateway scans above
  // read AI_GATEWAY_MODELS directly.
  return listCreditsLaneModels();
}

/**
 * First model in the DISPATCHABLE set — allowed by policy AND runnable on a
 * lane the user can actually pay for.
 *
 * Replaces the old `firstSelectableModel`, which walked
 * `[...CLAUDE_MODELS, ...CODEX_MODELS, ...OLLAMA_MODELS]` with no notion of
 * billing at all: it had no gateway entry for the credits lane, and it could
 * hand back an Ollama model nobody asked for.
 */
function firstDispatchableModel(
  resolvedLane: BillingLane | undefined,
  ollama: OllamaLaneAccess,
): ChatModel | undefined {
  const policy = getRendererModelPolicy();
  for (const lane of laneWalkOrder(resolvedLane, ollama)) {
    // An Ollama-only walk covers the installed, selectable models; the full
    // Ollama catalog would hand back a model this computer has not pulled.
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

/**
 * Best lane-aware guess with no `modelDefaults` available yet.
 *
 * Only for the startup window before preferences load. Returns `undefined`
 * when nothing is dispatchable, so callers keep their own last-resort constant
 * rather than being handed a model that cannot run.
 */
export function resolveFallbackDefaultModel(): ChatModel | undefined {
  const lastLane = getRendererLastResolvedLane();
  // Substitute only on a DEFINITIVE exclusion, never on a merely-unproven one.
  //
  // This runs in the startup window before the model registries hydrate, so
  // `DEFAULT_MODEL` (an alias form, `opus[1m]`) is not yet registry-resolvable
  // and a "prove it is runnable" test would reject it for everyone — quietly
  // downgrading every Claude subscriber to whatever model happens to sort
  // first. The only facts trustworthy this early are the negative ones: a
  // confirmed-signed-out Claude lane, or an explicit policy block.
  const claudeLaneExcluded =
    getRendererBillingLaneAvailability().claudeNativeAuth === false;
  const policyBlocked = isModelBlocked(DEFAULT_MODEL, getRendererModelPolicy());
  // An enforced org gateway is exactly such a definitive exclusion, and it is
  // knowable this early (it comes from the same account read as the policy).
  // Without it the startup window stamped the shipped Claude default for every
  // member of an enforcing org, which is the state the picker then refused.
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
  /** True when nothing in the catalog is both payable and policy-allowed. */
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
  // Returning the blocked model it was handed is what this used to do, and it
  // is the one thing that must not happen: the caller cannot tell a real
  // answer from a dead end, so a blocked model gets seeded and dies at dispatch.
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
  // Delegates to the shared repair so the renderer seed and the main-process
  // dispatch resolver cannot disagree about which lane a user lands on.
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
        // The credits lane is backed by the gateway route catalog; every other
        // lane by the model registry. They hydrate independently.
        lane === 'ai-credits'
          ? hasHydratedGatewayCatalog()
          : hasHydratedModelRegistry(),
      isRunnableOnLane: isModelRunnableForAccountOnLane,
      clampThinkingLevel: clampThinkingLevelForModel,
    },
  );
}

/**
 * Resolve the billing lane a fresh tab on this surface would be seeded onto.
 *
 * Exported so the composer's billing seed and the dead-end banner read exactly
 * the same decision the model stamp came from, rather than re-deriving it.
 */
export function resolveLaneForTarget(
  projectId: string,
  modelDefaults: ChatState['modelDefaults'],
): DefaultModelLaneResolution | undefined {
  if (!modelDefaults) return undefined;
  // No catalog, no opinion.
  //
  // Every judgement the resolver makes — which harness runs a model, whether an
  // id is real, which lane it belongs to — is answered out of the model
  // registries. Before they hydrate, `getExecutionHarnessForModel` cannot
  // confirm even a plain Claude model as Claude-runnable, so EVERY native lane
  // looks undispatchable and the walk falls through to the credits lane, whose
  // cold-catalog fail-open then accepts anything. The result is a
  // gateway-only model seeded for a user who may have no credits at all.
  //
  // `hasHydratedModelRegistry()` is the LOADING gate and is the right one here
  // (types.ts documents it as NOT interchangeable with the routability gate
  // `hasHydratedGatewayCatalog()`, which is what the credits lane uses once we
  // do have a catalog). Until it flips, defer to the user's persisted default —
  // today's behavior — instead of guessing.
  if (!hasHydratedModelRegistry()) return undefined;
  const isStandalone = isCoworkChatTarget(projectId);
  const byProvider = isStandalone
    ? modelDefaults.chatModelByProvider
    : modelDefaults.worktreeModelByProvider;
  const preferredProvider = isStandalone
    ? modelDefaults.chatProvider
    : modelDefaults.worktreeProvider;
  // See the note in `resolveTabDefaults`: a partial preferences file can leave
  // this map missing despite its type.
  if (!byProvider?.claude || !byProvider.codex) return undefined;
  // The preferred lane's own configured default is unclassifiable — the
  // catalog is hydrated but has no harness assignment for it (a stale
  // preference, a custom id, or a registry the snapshot never covered).
  //
  // We cannot place it on a lane, and the resolver's one candidate per native
  // lane means that alone would make BOTH native lanes look undispatchable and
  // drop the user onto credits. Not knowing what a model is has nothing to do
  // with how the user pays, so it must not decide how they pay: keep the
  // persisted default and offer no lane opinion.
  //
  // INTENTIONAL DIVERGENCE from main (CAN-1929 round-5). Main's
  // `resolveDefaultModelLaneForPreferences` runs `repairLaneDefaults`
  // unconditionally and would SUBSTITUTE a catalog model for this one. The
  // asymmetry is deliberate and runs in the safe direction: this side declines
  // to rewrite a model it cannot identify, which is what preserves a user's
  // custom or not-yet-known id in the composer instead of silently replacing
  // it. Making the renderer repair too was tried and rejected — it silently
  // rewrote exactly those ids, which is a worse outcome than the narrow
  // disagreement below.
  //
  // The residual disagreement is bounded: dispatch only consults the lane
  // default when the turn carries NO concrete model
  // (`worktree-chat-turn.ts`, `options.model === undefined`), so for every tab
  // the composer has stamped, the stamped model is what runs and the two sides
  // cannot disagree. It is reachable only for a model-less tab whose preferred
  // provider default is also unclassifiable, where main repairs and this side
  // holds — and there main's repaired answer is the one that actually runs.
  const preferredSelection =
    preferredProvider === 'codex'
      ? byProvider.codex
      : preferredProvider === 'ollama'
        ? byProvider.ollama
        : byProvider.claude;
  if (
    preferredSelection &&
    // An unlisted Ollama id now resolves the Ollama default harness, yet it
    // is still unclassifiable here.
    (getExecutionHarnessForModel(preferredSelection.model) === undefined ||
      isOllamaModel(preferredSelection.model)) &&
    !isSelectableOllamaModel(preferredSelection.model)
  ) {
    return undefined;
  }
  const orgGateway = orgGatewayLane();
  const personalGateway = personalGatewayCreditsLane();
  const ollamaPinned = preferredProvider === 'ollama';
  // Ollama-only default (billing setup gate): the installed, selectable
  // models published by `useOllamaReadiness`, mirroring main's
  // `resolveDefaultModelLaneForPreferences`. `undefined` (no answer yet, or a
  // window that never reads Ollama) leaves the resolver as it was.
  const readyOllamaModels = getRendererOllamaReadyModels();
  const ollamaReady =
    readyOllamaModels === undefined ? undefined : readyOllamaModels.length > 0;
  const firstReadyOllama = ollamaPinned ? undefined : readyOllamaModels?.[0];
  const repairedDefaults = laneDefaultsFor(byProvider);
  // `defaults.ollama` can be `null` or name a model no longer installed.
  // Supply the first qualifying model for this resolution only; the saved
  // default is never rewritten, so a later sign-in restores the old default.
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
    // Synthesized credits candidates carry a nominal `'high'`; clamp it against
    // the model exactly as the lane-default repair above does, so a gateway
    // entry with no supported thinking levels cannot hand the composer (or the
    // main resolver, which uses the same hook) a level it rejects.
    clampThinkingLevel: clampThinkingLevelForModel,
  });
}

/** How a new Bot chat in a Bot home is seeded: see {@link resolveTabDefaults}. */
interface BotTabStart {
  /** The configured model: the Default Bot model, or the Orchestrator's. */
  readonly configured: ChatModel;
  /** A Personal gateway's route for the configured model, when one carries it. */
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
  // Migrate the untouched shipped seed onto the resolved lane's selection
  // when it cannot be dispatched there. Two independent reasons:
  //
  //  - Lane runnability: `DEFAULT_APP_ADVISOR_MODEL` is a Codex model, so a
  //    Claude-only user would otherwise be handed a model they cannot run.
  //  - Guest eligibility (CAN-3637): on AI Credits a guest may run only the
  //    guest allowlist. The seed has a gateway route, so runnability alone
  //    kept it and a fresh guest's first Advisor turn was refused. The
  //    lane resolver already filtered its selection through the same policy.
  //
  // Native lanes run on the user's own subscription and keep the seed. An
  // explicitly configured value that differs from the shipped constant is
  // kept as-is; equality with the constant is the "untouched" signal.
  //
  // On the user's own AI gateway standing in for credits, a hosted route
  // bills credits the account doesn't have, so the seed is undispatchable
  // there too. Any configured model, seed or not, first moves to the
  // gateway's route for the same model: same model, a route that can pay.
  const personalGateway = advisorResolved?.personalGateway;
  const seedUndispatchable = (lane: BillingLane): boolean =>
    !isModelRunnableOnLane(lane, configured) ||
    (lane === 'ai-credits' &&
      (personalGateway !== undefined ||
        (getRendererGuestPrincipal() &&
          !isGuestAllowedCreditsModel(configured))));
  // Only gateway models the next send would accept (policy, runnable).
  const gatewayRoute = personalGateway
    ? personalGatewayEquivalentModel(configured, {
        models: personalGateway.models.filter(sendableGatewayModelFilter()),
      })
    : undefined;
  // Any configured model, seed or not, that this account confirmed it can't
  // bill (its sign-in is missing and AI Credits can't pay) would open every
  // new chat on the composer's "Can't use" notice. Start on the resolved
  // lane's model instead, the one the notice would offer. Unknown facts keep
  // the configured model, and the saved choice is never rewritten, so a later
  // sign-in brings it back.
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
    // `chatProvider`, not `worktreeProvider`: `isCoworkChatTarget` is true for
    // `APP_ADVISOR_PROJECT_ID`, so `resolveLaneForTarget` above derived this
    // same `ollamaPinned` from the CHAT provider. Reading the worktree one
    // here made the two halves disagree whenever the user's chat and worktree
    // defaults name different providers.
    ollamaLaneAccess(modelDefaults.chatProvider === 'ollama', advisorLane),
  );
  return { configured, gatewayRoute, selected };
}

/**
 * The model new Bot chats start on in place of the configured one, from the
 * same seed {@link resolveTabDefaults} stamps on them. The resolved lane's
 * model stands in when the configured model is the untouched shipped
 * Orchestrator model that lane cannot run, or any model this account
 * confirmed it can't bill. The first sendable model stands in for a
 * policy-blocked one (CAN-8597). Null
 * while they start on the configured model, or on a Personal gateway's
 * route for it, which is the same model.
 */
export function botStartStandIn(
  projectId: string,
  modelDefaults: ChatState['modelDefaults'],
): { readonly configured: ChatModel; readonly startModel: ChatModel } | null {
  if (!modelDefaults) return null;
  const { configured, gatewayRoute, selected } = resolveBotTabStart(
    projectId,
    modelDefaults,
  );
  if (gatewayRoute !== undefined || selected.model === configured) return null;
  return { configured, startModel: selected.model };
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
  // App Advisor tabs default to the dedicated appAdvisor* preferences (the
  // same defaults quick prompts, automations, and watchers consume), not the
  // generic cowork chat defaults its cowork classification would select.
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
  // `modelDefaults` is hydrated from a preferences file, and a partial or
  // corrupt one leaves the per-provider map missing even though the type says
  // otherwise. `resolveOverallDefault` dereferences `.claude` unguarded, so
  // this used to be a crash waiting for a caller that reached it early — which
  // lane resolution now is, since it re-runs whenever an auth probe settles.
  // Falling back to no opinion matches the persistence rule elsewhere: silent
  // defaults over throwing.
  const byProviderForSurface = isStandalone
    ? modelDefaults.chatModelByProvider
    : modelDefaults.worktreeModelByProvider;
  // Guard exactly what `resolveOverallDefault` will dereference, and no more.
  // Demanding every provider entry would bail on the legitimate shape where a
  // provider the user does not use is absent.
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
  // Lane resolution replaces `resolveOverallDefault` as the source of the seed:
  // the persisted per-provider default only describes WHAT the user prefers,
  // never whether they can pay for it. Its thinking level is still carried
  // through when the lane lands on that same model.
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
  const model =
    !getRendererModelGatewayEnforced() &&
    useFeatureFlagsStore
      .getState()
      .isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopCursorHarness.key)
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

/**
 * The provider default record's speed, read speed-first (its `speed`, then
 * its legacy `fastMode`), as the canonical pair. As before, the provider
 * default record — not the per-model default selection — decides the speed a
 * new tab starts with.
 */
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
  // A Claude model seeded while Gemini discovery settles stays in the app
  // composer. An explicitly selected terminal mode is applied separately.
  if (canDiscoverAntigravityDefault(projectId, modelDefaults)) return 'canopy';
  return getEffectiveClaudeChatInterfaceMode(
    resolvePersistedDefaultChatInterfaceMode(projectId, modelDefaults),
  );
}

/**
 * Resolve the remembered billing framework used to seed a fresh chat tab.
 *
 * Mirrors the user's last explicit "Use AI Credits" picker choice, cached into
 * `modelDefaults.billingFramework` from `PreferencesData.lastChatBillingFramework`.
 * Returns `undefined` when the user has never touched the toggle, so new chats
 * preserve today's behavior (the `aiCreditsRoutingMode` safety net) rather than
 * being force-seeded onto either framework.
 *
 * ONE EXCEPTION to that "never force-seed either framework" contract: when the
 * resolved lane IS `ai-credits`, the tab is force-seeded onto credits. The seed
 * is no longer a remembered preference in that case, it is a statement about
 * how the turn will actually be paid for, and two things read it that way —
 * `resolveGatewayToolSchemaProfile` picks the tool schema from it (a wrong
 * framework ships the wrong schema), and `NoBillingSourceBanner` scopes its
 * runtime trigger on `effectiveBillingFramework !== 'subscription'`, which
 * misfires if a credits-lane chat reports no framework at all.
 */
export function resolveBillingSeed(
  modelDefaults: ChatState['modelDefaults'],
  projectId?: string,
): ChatBillingFramework | undefined {
  if (projectId !== undefined) {
    const lane = resolveLaneForTarget(projectId, modelDefaults);
    // `!provisional` matches the gate main puts on its own durable lane write.
    // A PROVISIONAL credits resolution is a guess made while availability is
    // still UNKNOWN — at launch with `lastResolvedDefaultLane: 'ai-credits'`
    // the splice puts credits first and returns provisional — and seeding on it
    // wrote `aiCreditsRouting { active: true, scope: 'persistent' }`, the same
    // shape a deliberate user toggle writes, which `toPersistedTab` then
    // persisted. It self-corrected only while the tab stayed active and
    // pristine; switching worktrees or quitting first made the guess durable.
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

/**
 * The remembered "Use AI Credits" choice, unless AI Credits are settled as
 * unable to pay (and no Personal gateway stands in for them). A remembered
 * `'ai-credits'` at a confirmed zero balance would
 * seed every new chat onto a lane that cannot run, and the composer would claim
 * "paid with AI Credits" while nothing can pay. The stored preference is left
 * alone, so the choice seeds again once credits are eligible. Unknown
 * eligibility keeps the remembered choice.
 */
export function rememberedBillingSeed(
  modelDefaults: ChatState['modelDefaults'],
): ChatBillingFramework | undefined {
  const remembered = modelDefaults?.billingFramework;
  if (
    remembered === 'ai-credits' &&
    getRendererBillingLaneAvailability().creditsEligible === false &&
    // A Personal gateway stands in for AI Credits on the same lane, so its
    // routed choice still pays.
    personalGatewayCreditsLane() === undefined
  ) {
    return undefined;
  }
  return remembered;
}

/** Resolve the deferred-tools permission used only when a fresh tab is made. */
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
  // The pipeline-editor assistant must always use the Canopy-native runtime;
  // the managed Claude Code terminal can't host its MCP tools. Force canopy
  // regardless of the user's default chat interface mode.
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

/**
 * Resolve the per-provider default selection for the given projectId's chat
 * kind (standalone vs worktree). Returns undefined if the provider has no
 * configured default (e.g. Ollama with no installed models).
 */
export function resolveProviderDefaults(
  projectId: string,
  modelDefaults: ChatState['modelDefaults'],
  provider: AgentProviderType,
): { model?: ChatModel; thinkingLevel?: ThinkingLevel } {
  if (!modelDefaults) return {};
  const byProvider = isCoworkChatTarget(projectId)
    ? modelDefaults.chatModelByProvider
    : modelDefaults.worktreeModelByProvider;
  if (provider === 'ollama' || provider === 'antigravity') {
    return byProvider[provider] ?? {};
  }
  const selection = provider === 'codex' ? byProvider.codex : byProvider.claude;
  return { model: selection.model, thinkingLevel: selection.thinkingLevel };
}

export function resolveFallbackModelForDeletedOllama(
  projectId: string,
  modelDefaults: ChatState['modelDefaults'],
  availableOllamaModels: readonly ChatModel[],
): ChatModel {
  const nextOllamaModel = availableOllamaModels[0];
  if (nextOllamaModel) {
    return nextOllamaModel;
  }

  return resolveTabDefaults(projectId, modelDefaults).model ?? DEFAULT_MODEL;
}
