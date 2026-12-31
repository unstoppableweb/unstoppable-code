import { modelDefaultsScope } from '@canopy/core-runtime/node/preferences/domain';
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
import { readCopilotServiceRefusal } from '../../copilot/service-refusal';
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

async function daemonSendDelivery(
  target: { projectId: string; worktreeId: string; chatId: string },
  userMessageId: string,
): Promise<'accepted' | 'queued' | undefined> {
  const [{ daemonMessageDelivery }, { mainHostedTurnFor }] = await Promise.all([
    import('../../canopy-runtime/daemon-chat-message-lookup'),
    import('../../canopy-runtime/daemon-chat-provider-event-route'),
  ]);
  const queued = mainHostedTurnFor(target, userMessageId)?.queuedAtSend;
  if (queued !== undefined) return queued ? 'queued' : 'accepted';
  return daemonMessageDelivery(target, userMessageId);
}

export async function sendReceiptFields(
  target: { projectId: string; worktreeId: string; chatId: string },
  userMessageId: string | undefined,
): Promise<{ userMessageId?: string; delivery?: 'accepted' | 'queued' }> {
  if (!userMessageId) return {};
  try {
    const { getChatQueueService, isMainChatQueueAdmitted } =
      await import('../../services/chat-queue-access');
    if (!isMainChatQueueAdmitted()) {
      const delivery = await daemonSendDelivery(target, userMessageId);
      return { userMessageId, ...(delivery !== undefined && { delivery }) };
    }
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

export interface RemoteCreateTabModel {
  model: ChatModel;
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
}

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

const REMEMBERED_CREDITS_SEED_READ_BOUND_MS = 1_500;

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

interface ResolvedRemoteCreateTabSeed {
  seed: RemoteCreateTabSeed;
  rememberLane?: () => void;
  defaultLaneBillsAiCredits?: true;
}

async function resolveRemoteCreateTabSeedWithOptions(
  projectId: string,
  requested: RemoteCreateTabModel | undefined,
  options: {
    approvalCompatibleDefault?: boolean;
    workOwner?: WorkOwner;
    deferLanePersistence: boolean;
    preferences?: PreferencesData;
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
  const laneScope = modelDefaultsScope({ coworkProject: cowork });
  const laneVersion = options.deferLanePersistence
    ? (options.deferredLaneVersion ?? captureDeferredDefaultLaneVersion())
    : undefined;
  const resolution = await resolveLaneAwareDefaultSelection(
    preferences,
    laneScope,
    {
      workspaceId: projectId,
      ...(options.workOwner && { workOwner: options.workOwner }),
    },
    options.approvalCompatibleDefault
      ? approvalCompatibleDefaultProvider(preferences, laneScope)
      : undefined,
    undefined,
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
  const providerType = getProviderForModel(model);
  const billingSeed = remoteCreateTabBillingSeed(
    providerType,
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
  options?: { approvalCompatibleDefault?: boolean; workOwner?: WorkOwner },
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
    await assertAgentModelAdmission(
      model,
      {
        ...target,
        executionHarness:
          requested.executionHarness ?? getExecutionHarnessForModel(model),
      },
      { askOnce: true },
    );
  } catch (error) {
    if (error instanceof AgentModelSelectionError) {
      return { outcome: 'refused', reason: error.message };
    }
    throw error;
  }
  const workOwner = await resolveAiCreditsScopeOwner(
    {
      kind: 'work',
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
    },
    { askOnce: true },
  );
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
      reason:
        (await readCopilotServiceRefusal())?.message ??
        'Connect Copilot in the desktop app to use it here.',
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

export async function remoteCreateTabModelRefusal(
  target: { projectId: string; worktreeId: string; chatId: string },
  requested: RemoteCreateTabModel,
): Promise<string | null> {
  const admission = await admitRemoteCreateTabModel(target, requested);
  return admission.outcome === 'refused' ? admission.reason : null;
}

export function remoteCreateTabNoModelMessage(
  missing: 'billing-lane' | 'policy-allowance' | 'both',
): string {
  return missing === 'policy-allowance'
    ? 'Your organization policy allows no model that can run a new chat.'
    : 'No model is available for a new chat. Add a billing source, then try again.';
}

export const ONE_WINDOW_CREATE_TARGET_UNAVAILABLE_REASON =
  'This workspace or task is no longer available on the host computer.';

export function isOneWindowCreateTargetActive(scope: {
  projectId: string;
  worktreeId: string;
}): boolean {
  return (
    !hasWorkspaceDeletionLease(scope.projectId) &&
    !isWorkspaceTargetRemovalPending(scope.projectId, scope.worktreeId)
  );
}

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
  unconfirmed: boolean;
}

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

const ONE_WINDOW_DEFAULT_MODEL_UNAVAILABLE_REASON =
  'The default model could not be loaded. Try creating the chat again.';

export async function prepareOneWindowCreateTab(
  scope: { projectId: string; worktreeId: string },
  command: Extract<ChatCommand, { type: 'chat.create_tab' }>,
): Promise<PreparedChatCreateTabResult> {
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
