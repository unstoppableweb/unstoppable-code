/**
 * What a remote controller's new chat is born with, and what a remote send
 * reports back. Shared by the hosted controller (CAN-5985), agent messaging
 * and Portal's create while Portal still runs.
 */
import { listPersonalGatewayDefaultModels } from '@canopy/desktop-shared/lib/org-model-gateway';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  AI_GATEWAY_MODELS,
  getExecutionHarnessForModel,
  getProviderForModel,
  hasHydratedGatewayCatalog,
  hasHydratedModelRegistry,
  isInheritingAgentModel,
  isSelectableOllamaModel,
  resolveProviderModelConfig,
  resolveKnownModel,
  resolveRuntimeModel,
  type AgentProviderType,
  type ChatCommand,
  type ChatModel,
  type ModelHarness,
  type PreferencesData,
  type PreparedChatCreateTabResult,
} from '@canopy/desktop-shared/types';
import { AgentModelSelectionError } from '@canopy/execution-engine/lib/agent-model-selection';
import { getRawAntigravityModelId } from '@canopy/execution-engine/lib/antigravity-models';
import {
  parseOrgGatewayModelId,
  resolveOwnerGatewayModelId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  assertAgentModelAdmission,
  formatInheritedAgentRoute,
  pinInheritingAgentToDestination,
} from '../../agents/agent-default-model';
import { getAiCreditsRoutingContextWithStatus } from '../../agents/ai-credits-routing';
import {
  resolveAiCreditsScopeOwner,
  resolveInvocationWorkOwner,
  resolveNavigationWorkOwner,
} from '../../agents/work-owner';
import {
  readAccountProxySessionRouteForPreflight,
  type AccountProxyPreflightRoute,
} from '../../account-proxy/routing';
import {
  antigravityRuntimeStatus,
  isAntigravityConnectionEnabled,
} from '../../antigravity/connection';
import { getCurrentModelGatewayIndex } from '../../lib/model-gateway-state';
import { raceWithTimeout } from '../../memory/memory-context';
import { isCopilotRuntimeAvailable } from '../../copilot/runtime-availability';
import { isCursorRuntimeAvailable } from '../../cursor/runtime-availability';
import {
  approvalCompatibleDefaultProvider,
  captureDeferredDefaultLaneVersion,
  rememberResolvedDefaultLane,
  resolveLaneAwareDefaultSelection,
  type AccountProxyReadiness,
} from '../../lib/default-model-lane-resolver';
import { checkModelGatewayRoute } from '../../lib/model-gateway-state';
import { isModelBlockedByStoredPolicy } from '../../lib/model-policy-state';
import { readWorkEntriesFile } from '../../lib/cowork-work-entries-file';
import {
  readPreferencesFile,
  readPreferencesFileDetailed,
} from '../../lib/preferences-store';
import { readWorkspaceIndexEntryDetailed } from '../../lib/sidebar-items';
import { readWorkspaceWorktreesDetailed } from '../../lib/workspace-persistence';
import { isCoworkWorkspace } from '../../lib/workspace-registry';
import { isWorkspaceTargetRemovalPending } from '../../lib/workspace-target-exclusion';
import { isOpenCodeRuntimeAvailable } from '../../opencode/runtime-availability';
import { hasWorkspaceDeletionLease } from '../../services/split-lock-service';

/**
 * The committed user message and whether it started its turn or waits behind
 * the running one, for remote writers to report. The message is already
 * committed, so a failed queue lookup only omits `delivery`.
 */
export async function sendReceiptFields(
  target: { projectId: string; worktreeId: string; chatId: string },
  userMessageId: string | undefined,
): Promise<{ userMessageId?: string; delivery?: 'accepted' | 'queued' }> {
  if (!userMessageId) return {};
  try {
    const { getChatQueueService } =
      await import('../../services/chat-queue-service');
    const queue = getChatQueueService();
    const queued =
      queue.holdsUserMessage(target, userMessageId) &&
      queue.runningTurnUserMessageId(target) !== userMessageId;
    return { userMessageId, delivery: queued ? 'queued' : 'accepted' };
  } catch {
    return { userMessageId };
  }
}

export type RemoteCreateTabSeed =
  | {
      noDispatchableModel: 'billing-lane' | 'policy-allowance' | 'both';
      /**
       * CAN-5727: on a billing dead end, the provider whose own sign-in would
       * open a lane for the default; `either` when Claude's or Codex's does.
       */
      signInProvider?: 'claude' | 'codex' | 'either';
    }
  | Pick<
      Extract<ChatCommand, { type: 'chat.create_tab' }>,
      | 'model'
      | 'defaultStampModel'
      | 'providerType'
      | 'modelConfig'
      | 'deferredToolsAllowed'
      | 'aiCreditsRouting'
      | 'subscriptionBillingOverride'
    >;

/** A model a remote client chose for a chat it is creating (New Task). */
export interface RemoteCreateTabModel {
  model: ChatModel;
  providerType?: AgentProviderType;
  /** The harness the request chose; the model's default when omitted. */
  executionHarness?: ModelHarness;
}

/** Billing defaults for a remotely created tab on `providerType`. */
function remoteCreateTabBillingSeed(
  providerType: AgentProviderType | undefined,
  billingFramework: string | undefined,
): Pick<
  Extract<ChatCommand, { type: 'chat.create_tab' }>,
  'aiCreditsRouting' | 'subscriptionBillingOverride'
> {
  if (
    providerType === 'cursor' ||
    providerType === 'copilot' ||
    providerType === 'antigravity' ||
    providerType === 'opencode'
  )
    return {};
  if (billingFramework === 'ai-credits')
    return {
      aiCreditsRouting: {
        active: true,
        scope: 'persistent',
        activatedAt: Date.now(),
      },
    };
  return billingFramework === 'subscription'
    ? { subscriptionBillingOverride: true }
    : {};
}

/**
 * Bound on the one credits read the remembered seed waits for. Creating a tab
 * must never hang on the cloud: past this, the remembered choice is kept and
 * the session's typed `no_billing_source` refusal is the backstop.
 */
const REMEMBERED_CREDITS_SEED_READ_BOUND_MS = 1_500;

/**
 * The remembered billing choice a remotely created tab is seeded with: the
 * stored `lastChatBillingFramework`, except a remembered `'ai-credits'` when
 * the credits read for this workspace's owner has SETTLED as ineligible
 * (billing setup gate, 2026-11-25). Mirrors the renderer's
 * `rememberedBillingSeed`: a Personal gateway stands in for AI Credits on the
 * same lane and keeps the seed; an unknown, degraded, failed or slow read
 * keeps it. The stored preference is never rewritten, so the choice seeds
 * again once credits are eligible.
 *
 * One divergence: the renderer counts a Personal gateway only for Personal
 * work (`isOrgGatewayExcluded`), while this keeps the seed whenever one is
 * listed, so it never pays the owner and credits reads for that user. An
 * organization chat created this way at a settled zero balance keeps the
 * credits seed, and main's typed No billing source refusal answers its first
 * turn.
 */
async function rememberedRemoteBillingFramework(
  projectId: string,
  remembered: string | undefined,
): Promise<string | undefined> {
  if (remembered !== 'ai-credits') return remembered;
  if (
    listPersonalGatewayDefaultModels(
      getCurrentModelGatewayIndex(),
      AI_GATEWAY_MODELS,
    ).length > 0
  )
    return remembered;
  // `null` on a failed or slow read, which keeps the remembered choice.
  const answer = await raceWithTimeout(
    resolveInvocationWorkOwner({ projectId }).then((owner) =>
      getAiCreditsRoutingContextWithStatus({ owner }),
    ),
    REMEMBERED_CREDITS_SEED_READ_BOUND_MS,
  );
  const context = answer?.context ?? null;
  return context !== null &&
    context.creditsEligibilityKnown &&
    !context.creditsEligible
    ? undefined
    : remembered;
}

/**
 * The defaults a remotely created tab is born with. Mirrors what the desktop
 * renderer's own `+` button seeds (`appendNewTab`): the scoped default model
 * and the deferred-tools default. Project default plugins are not copied in;
 * the chat inherits them live at each turn. Interface mode is intentionally
 * left unset — its default is gated on a
 * renderer-owned flag and a missing value already hydrates as the native
 * chat, which is the only mode a remote client can drive.
 */
interface ResolvedRemoteCreateTabSeed {
  seed: RemoteCreateTabSeed;
  rememberLane?: () => void;
  /** The default lane resolved onto AI Credits, not a Personal gateway. */
  defaultLaneBillsAiCredits?: true;
}

async function resolveRemoteCreateTabSeedWithOptions(
  projectId: string,
  requested: RemoteCreateTabModel | undefined,
  options: {
    approvalCompatibleDefault?: boolean;
    deferLanePersistence: boolean;
    preferences?: PreferencesData;
    /** Captured when the create started, so writes order by start. */
    deferredLaneVersion?: number;
    accountProxyReadiness?: AccountProxyReadiness;
  },
): Promise<ResolvedRemoteCreateTabSeed> {
  const cowork = isCoworkWorkspace(projectId);
  const preferences = options.preferences ?? (await readPreferencesFile());
  const deferredToolsAllowed =
    (cowork
      ? preferences.deferredToolsStandaloneChatsEnabled
      : preferences.deferredToolsWorktreeChatsEnabled) ?? true;
  if (requested) {
    // An explicit choice, as the desktop New Task creates its tab with the
    // composer's model. No `defaultStampModel`: a later default change must
    // not reconcile the user's pick away. The send preflight still judges the
    // model's billing lanes before the first message commits.
    const providerType =
      requested.providerType ?? getProviderForModel(requested.model);
    return {
      seed: {
        model: requested.model,
        ...(providerType
          ? {
              providerType,
              modelConfig: resolveProviderModelConfig(
                providerType,
                {},
                preferences.providerModelConfigDefaults,
              ),
            }
          : {}),
        deferredToolsAllowed,
        ...remoteCreateTabBillingSeed(
          providerType,
          await rememberedRemoteBillingFramework(
            projectId,
            preferences.lastChatBillingFramework,
          ),
        ),
      },
    };
  }
  const laneScope = cowork ? 'chat' : 'worktree';
  const laneVersion = options.deferLanePersistence
    ? (options.deferredLaneVersion ?? captureDeferredDefaultLaneVersion())
    : undefined;
  const resolution = await resolveLaneAwareDefaultSelection(
    preferences,
    laneScope,
    // Same workspace the eventual session spawn resolves its Canopy
    // Environments credentials for.
    { workspaceId: projectId },
    options.approvalCompatibleDefault
      ? approvalCompatibleDefaultProvider(preferences, laneScope)
      : undefined,
    undefined,
    // Creating a tab is not a statement about the user's default model, so
    // it must not stamp the Portal catalog projection (a debounced
    // preferences write).
    false,
    !options.deferLanePersistence,
    options.accountProxyReadiness,
  );
  if (resolution.outcome === 'no-dispatchable-model') {
    const natives = resolution.lanesNeeded.filter(
      (lane) => lane === 'claude-native' || lane === 'codex-native',
    );
    const signInProvider =
      natives.length === 0
        ? undefined
        : natives.length > 1
          ? ('either' as const)
          : natives[0] === 'codex-native'
            ? ('codex' as const)
            : ('claude' as const);
    return {
      seed: {
        noDispatchableModel:
          resolution.missing === 'policy-allowance' ||
          (resolution.missing === 'both' && !resolution.hasPolicyAllowedLane)
            ? 'policy-allowance'
            : resolution.missing,
        ...(resolution.missing === 'billing-lane' &&
        signInProvider !== undefined
          ? { signInProvider }
          : {}),
      },
    };
  }
  const { selection } = resolution;
  const model = resolveKnownModel(selection.model) ?? selection.model;
  // `getProviderForModel`, not `requireProviderForModel`: a gateway or custom
  // model whose catalog has not hydrated yet is still a valid default, and
  // dispatch derives the provider again from the model at send time. Failing
  // the create here turned a resolvable default into a dead `+` button.
  const providerType = getProviderForModel(model);
  const billingSeed = remoteCreateTabBillingSeed(
    providerType,
    // A resolved credits lane force-seeds credits, as before; only the
    // remembered choice is judged against a settled ineligible balance.
    resolution.lane === 'ai-credits' && !resolution.provisional
      ? 'ai-credits'
      : await rememberedRemoteBillingFramework(
          projectId,
          preferences.lastChatBillingFramework,
        ),
  );
  const rememberLane =
    laneVersion !== undefined && !resolution.provisional
      ? (): void =>
          rememberResolvedDefaultLane(laneScope, resolution.lane, laneVersion)
      : undefined;
  return {
    seed: {
      model,
      defaultStampModel: model,
      ...(providerType ? { providerType } : {}),
      modelConfig: providerType
        ? resolveProviderModelConfig(
            providerType,
            selection,
            preferences.providerModelConfigDefaults,
          )
        : {
            ...selection.modelConfig,
            thinkingLevel: selection.thinkingLevel,
          },
      deferredToolsAllowed,
      ...billingSeed,
    },
    ...(rememberLane ? { rememberLane } : {}),
    ...(resolution.lane === 'ai-credits' && !resolution.personalGateway
      ? { defaultLaneBillsAiCredits: true }
      : {}),
  };
}

export async function resolveRemoteCreateTabSeed(
  projectId: string,
  requested?: RemoteCreateTabModel,
  options?: { approvalCompatibleDefault?: boolean },
): Promise<RemoteCreateTabSeed> {
  const { seed } = await resolveRemoteCreateTabSeedWithOptions(
    projectId,
    requested,
    { deferLanePersistence: false, ...options },
  );
  return seed;
}

type RemoteCreateTabModelAdmission =
  | { outcome: 'admitted'; model: ChatModel }
  | { outcome: 'refused'; reason: string };

async function admitRemoteCreateTabModel(
  target: { projectId: string; worktreeId: string; chatId: string },
  requested: RemoteCreateTabModel,
  options?: {
    preferences?: PreferencesData;
    requireRunnableModel?: boolean;
    allowPreferenceRecovery?: boolean;
    persistLane?: boolean;
  },
): Promise<RemoteCreateTabModelAdmission> {
  let model: ChatModel;
  try {
    model = await pinInheritingAgentToDestination(
      requested.model,
      target.projectId,
      {
        persistLane: options?.persistLane ?? true,
        preferences: options?.preferences,
      },
    );
    await assertAgentModelAdmission(model, {
      ...target,
      executionHarness:
        requested.executionHarness ?? getExecutionHarnessForModel(model),
    });
  } catch (error) {
    if (error instanceof AgentModelSelectionError) {
      return { outcome: 'refused', reason: error.message };
    }
    throw error;
  }
  const workOwner = await resolveAiCreditsScopeOwner({
    kind: 'work',
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
  });
  const effectiveModel = resolveOwnerGatewayModelId(
    model,
    workOwner ?? undefined,
  );
  const runtimeModel = resolveRuntimeModel(effectiveModel) ?? effectiveModel;
  const provider =
    requested.providerType ?? getProviderForModel(effectiveModel);
  const harness =
    requested.executionHarness ?? getExecutionHarnessForModel(effectiveModel);
  const catalogStillLoading =
    !hasHydratedModelRegistry() ||
    (parseOrgGatewayModelId(effectiveModel) !== undefined &&
      !hasHydratedGatewayCatalog());
  if (
    options?.requireRunnableModel &&
    (provider === undefined || harness === undefined) &&
    !catalogStillLoading
  ) {
    return {
      outcome: 'refused',
      reason: `Model "${model}" is not available on this computer. Choose another model.`,
    };
  }
  if (
    options?.requireRunnableModel &&
    provider === 'ollama' &&
    !isSelectableOllamaModel(runtimeModel)
  ) {
    return {
      outcome: 'refused',
      reason: `Model "${model}" is not available on this computer. Choose another model.`,
    };
  }
  const runtimePrefOptions =
    options?.allowPreferenceRecovery === false
      ? { allowPreferenceRecovery: false }
      : undefined;
  if (
    (provider === 'cursor' || harness === 'cursor') &&
    !(await isCursorRuntimeAvailable(runtimePrefOptions))
  ) {
    return {
      outcome: 'refused',
      reason: 'Connect Cursor in the desktop app to use it here.',
    };
  }
  if (
    (provider === 'copilot' || harness === 'copilot') &&
    !(await isCopilotRuntimeAvailable(runtimePrefOptions))
  ) {
    return {
      outcome: 'refused',
      reason: 'Connect Copilot in the desktop app to use it here.',
    };
  }
  if (
    (provider === 'opencode' || harness === 'opencode') &&
    !(await isOpenCodeRuntimeAvailable(runtimePrefOptions))
  ) {
    return {
      outcome: 'refused',
      reason: 'Connect OpenCode in the desktop app to use it here.',
    };
  }
  if (
    options?.requireRunnableModel &&
    (provider === 'antigravity' || harness === 'antigravity')
  ) {
    // A connected account with no Antigravity runtime installed would save a
    // tab whose first send can't launch.
    if (
      !(await isAntigravityConnectionEnabled()) ||
      (await antigravityRuntimeStatus().catch(() => null))?.installed !== true
    ) {
      return {
        outcome: 'refused',
        reason: 'Connect Google in the desktop app to use it here.',
      };
    }
    const rawAntigravityModel = getRawAntigravityModelId(runtimeModel);
    if (!rawAntigravityModel || !rawAntigravityModel.startsWith('gemini-')) {
      return {
        outcome: 'refused',
        reason: 'Choose a Google subscription model for this chat.',
      };
    }
  }
  if (options?.requireRunnableModel) {
    const gatewayCheck = await checkModelGatewayRoute(
      runtimeModel,
      workOwner ?? undefined,
    );
    if (!gatewayCheck.ok) {
      return { outcome: 'refused', reason: gatewayCheck.message };
    }
  }
  if (await isModelBlockedByStoredPolicy(effectiveModel, workOwner)) {
    return {
      outcome: 'refused',
      reason: 'This model is blocked by your organization policy.',
    };
  }
  return { outcome: 'admitted', model: effectiveModel };
}

/**
 * Why a remote client may not create a chat on `requested`: a runtime that is
 * not connected, or a model the work owner's policy blocks. Null when it may.
 * Shared by Portal's create and the hosted controller's (CAN-5985).
 */
export async function remoteCreateTabModelRefusal(
  target: { projectId: string; worktreeId: string; chatId: string },
  requested: RemoteCreateTabModel,
): Promise<string | null> {
  const admission = await admitRemoteCreateTabModel(target, requested);
  return admission.outcome === 'refused' ? admission.reason : null;
}

/**
 * The refusal for a create seed that has no model to run, as Portal's create
 * reports it: never a modelless tab.
 */
export function remoteCreateTabNoModelMessage(
  missing: 'billing-lane' | 'policy-allowance' | 'both',
): string {
  return missing === 'policy-allowance'
    ? 'Your organization policy allows no model that can run a new chat.'
    : 'No model is available for a new chat. Add a billing source, then try again.';
}

/**
 * Host-side seeding and model preflight for a one-window session's new chat
 * (CAN-7907). Runs only for a fresh command ID (after receipt lookup), so
 * retried AI Credits creates return the saved receipt without re-seeding.
 * Reads preferences via `readPreferencesFileDetailed()` (no recovery writes)
 * and reads the default lane without saving preferences; any remembered lane
 * is returned in `onCommitted` so the caller writes it only after the guarded
 * create commits.
 */
export const ONE_WINDOW_CREATE_TARGET_UNAVAILABLE_REASON =
  'This workspace or task is no longer available on the host computer.';

/**
 * Synchronous check for in-flight host deletion signals on a one-window
 * create target, used at the final synchronous publication boundary.
 */
export function isOneWindowCreateTargetActive(scope: {
  projectId: string;
  worktreeId: string;
}): boolean {
  return (
    !hasWorkspaceDeletionLease(scope.projectId) &&
    !isWorkspaceTargetRemovalPending(scope.projectId, scope.worktreeId)
  );
}

/**
 * Read-only check that a one-window `chat.create_tab` target names a
 * currently registered workspace and worktree (or Work Entry) on this host.
 * Fails closed on missing or unreadable registries and writes nothing.
 */
export async function isOneWindowCreateTargetRegistered(scope: {
  projectId: string;
  worktreeId: string;
}): Promise<boolean> {
  if (!isOneWindowCreateTargetActive(scope)) return false;
  const indexEntry = await readWorkspaceIndexEntryDetailed(
    scope.projectId,
  ).catch(() => null);
  if (!indexEntry) return false;
  if (indexEntry.entry.type === 'cowork') {
    const workEntries = await readWorkEntriesFile(scope.projectId, {
      strict: true,
    }).catch(() => null);
    return (
      workEntries !== null &&
      workEntries.entries.some((entry) => entry.id === scope.worktreeId) &&
      isOneWindowCreateTargetActive(scope)
    );
  }
  if (
    indexEntry.entry.type === 'single-repo' ||
    indexEntry.entry.type === 'multi-repo'
  ) {
    const worktrees = await readWorkspaceWorktreesDetailed(scope.projectId, {
      persistRemovalCleanup: false,
    }).catch(() => null);
    if (
      !worktrees ||
      (worktrees.authority !== 'ok' && worktrees.authority !== 'partial')
    ) {
      return false;
    }
    return (
      worktrees.worktrees.some(
        (worktree) => worktree.uuid === scope.worktreeId,
      ) && isOneWindowCreateTargetActive(scope)
    );
  }
  return false;
}

interface OneWindowAccountProxyRoutes {
  readiness: AccountProxyReadiness;
  /** The proxy routes Claude or Codex but couldn't be confirmed. */
  unconfirmed: boolean;
}

/**
 * Refreshes a stale account-proxy snapshot before a one-window create picks
 * its default lane, then reads each harness's route once (CAN-7907). The lane
 * resolver and the AI Credits guard both use this one read, so the snapshot
 * can't expire between them. The owner is resolved as the lane resolver
 * resolves it: the workspace's, else the navigation context's.
 */
async function readOneWindowAccountProxyRoutes(
  projectId: string,
): Promise<OneWindowAccountProxyRoutes> {
  const resolveWorkOwner = async (): Promise<WorkOwner | undefined> =>
    (await resolveInvocationWorkOwner({ projectId })) ??
    resolveNavigationWorkOwner();
  const [claude, codex] = await Promise.all([
    readAccountProxySessionRouteForPreflight({
      harness: 'claude',
      resolveWorkOwner,
    }),
    readAccountProxySessionRouteForPreflight({
      harness: 'codex',
      resolveWorkOwner,
    }),
  ]).catch((): [AccountProxyPreflightRoute, AccountProxyPreflightRoute] => [
    'unconfirmed',
    'unconfirmed',
  ]);
  return {
    readiness: { claude: claude === 'ready', codex: codex === 'ready' },
    unconfirmed: claude === 'unconfirmed' || codex === 'unconfirmed',
  };
}

/**
 * A retryable refusal for a default the preflight couldn't settle. That
 * includes a default lane on AI Credits while the proxy is unconfirmed: it may
 * have skipped a working proxy, so the create is refused instead of billing
 * paid credits without a word, and a retry after the proxy's next refresh
 * works.
 */
const ONE_WINDOW_DEFAULT_MODEL_UNAVAILABLE_REASON =
  'The default model could not be loaded. Try creating the chat again.';

export async function prepareOneWindowCreateTab(
  scope: { projectId: string; worktreeId: string },
  command: Extract<ChatCommand, { type: 'chat.create_tab' }>,
): Promise<PreparedChatCreateTabResult> {
  // Before any await, so a remembered lane orders by when the create started.
  const deferredLaneVersion = captureDeferredDefaultLaneVersion();
  if (!(await isOneWindowCreateTargetRegistered(scope))) {
    return {
      outcome: 'rejected',
      reason: ONE_WINDOW_CREATE_TARGET_UNAVAILABLE_REASON,
    };
  }
  const preferencesRead = await readPreferencesFileDetailed().catch(() => null);
  if (preferencesRead === null || preferencesRead.authority === 'unreadable') {
    return {
      outcome: 'rejected',
      reason:
        'The default model could not be loaded. Try creating the chat again.',
    };
  }
  const { preferences } = preferencesRead;
  const requestedModel =
    command.model === undefined
      ? undefined
      : (resolveKnownModel(command.model) ?? command.model);
  const target = {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    chatId: command.tabId,
  };
  const planModeField =
    typeof command.planMode === 'boolean' ? { planMode: command.planMode } : {};
  // The controller's plugin selections replace the seed's, as a hosted
  // controller's do (CAN-7868).
  const pluginSelectionsField =
    command.pluginSelections === undefined
      ? {}
      : { pluginSelections: command.pluginSelections };

  if (requestedModel !== undefined && isInheritingAgentModel(requestedModel)) {
    const accountProxy = await readOneWindowAccountProxyRoutes(scope.projectId);
    const resolved = await resolveRemoteCreateTabSeedWithOptions(
      scope.projectId,
      undefined,
      {
        deferLanePersistence: true,
        preferences,
        deferredLaneVersion,
        accountProxyReadiness: accountProxy.readiness,
      },
    ).catch(() => null);
    if (resolved === null) {
      return {
        outcome: 'rejected',
        reason:
          'The default model could not be loaded. Try creating the chat again.',
      };
    }
    if ('noDispatchableModel' in resolved.seed) {
      return {
        outcome: 'rejected',
        reason:
          "Couldn't use this Agent because no default model is available. Choose another model or set an available default in Settings.",
      };
    }
    if (
      !resolved.seed.model ||
      (resolved.defaultLaneBillsAiCredits && accountProxy.unconfirmed)
    ) {
      return {
        outcome: 'rejected',
        reason: ONE_WINDOW_DEFAULT_MODEL_UNAVAILABLE_REASON,
      };
    }
    let pinnedModel: ChatModel;
    try {
      pinnedModel = formatInheritedAgentRoute(
        requestedModel,
        resolved.seed.model,
      );
    } catch (error) {
      if (error instanceof AgentModelSelectionError) {
        return { outcome: 'rejected', reason: error.message };
      }
      throw error;
    }
    const admission = await admitRemoteCreateTabModel(
      target,
      { model: pinnedModel },
      {
        preferences,
        requireRunnableModel: true,
        allowPreferenceRecovery: false,
        persistLane: false,
      },
    );
    if (admission.outcome === 'refused') {
      return { outcome: 'rejected', reason: admission.reason };
    }
    const { defaultStampModel: _omittedDefaultStamp, ...seedWithoutStamp } =
      resolved.seed;
    void _omittedDefaultStamp;
    return {
      outcome: 'ready',
      command: {
        ...seedWithoutStamp,
        model: admission.model,
        type: 'chat.create_tab',
        tabId: command.tabId,
        ...planModeField,
        ...pluginSelectionsField,
      },
      ...(resolved.rememberLane ? { onCommitted: resolved.rememberLane } : {}),
    };
  }

  let admittedModel: ChatModel | undefined;
  if (requestedModel !== undefined) {
    const admission = await admitRemoteCreateTabModel(
      target,
      { model: requestedModel },
      {
        preferences,
        requireRunnableModel: true,
        allowPreferenceRecovery: false,
        persistLane: false,
      },
    );
    if (admission.outcome === 'refused') {
      return { outcome: 'rejected', reason: admission.reason };
    }
    admittedModel = admission.model;
  }
  const accountProxy =
    admittedModel === undefined
      ? await readOneWindowAccountProxyRoutes(scope.projectId)
      : undefined;
  const resolved = await resolveRemoteCreateTabSeedWithOptions(
    scope.projectId,
    admittedModel === undefined ? undefined : { model: admittedModel },
    {
      deferLanePersistence: true,
      preferences,
      deferredLaneVersion,
      ...(accountProxy
        ? { accountProxyReadiness: accountProxy.readiness }
        : {}),
    },
  ).catch(() => null);
  if (resolved === null) {
    return {
      outcome: 'rejected',
      reason:
        'The default model could not be loaded. Try creating the chat again.',
    };
  }
  if ('noDispatchableModel' in resolved.seed) {
    return {
      outcome: 'rejected',
      reason: remoteCreateTabNoModelMessage(resolved.seed.noDispatchableModel),
    };
  }
  if (resolved.defaultLaneBillsAiCredits && accountProxy?.unconfirmed) {
    return {
      outcome: 'rejected',
      reason: ONE_WINDOW_DEFAULT_MODEL_UNAVAILABLE_REASON,
    };
  }
  return {
    outcome: 'ready',
    command: {
      ...resolved.seed,
      type: 'chat.create_tab',
      tabId: command.tabId,
      ...planModeField,
      ...pluginSelectionsField,
    },
    ...(resolved.rememberLane ? { onCommitted: resolved.rememberLane } : {}),
  };
}
