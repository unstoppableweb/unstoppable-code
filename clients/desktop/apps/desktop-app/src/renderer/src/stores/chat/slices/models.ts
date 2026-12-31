import { leftoverHarnessOf } from '@canopy/agent-transcript/lib/leftover-harness';
import {
  beginQueuedHookEdit,
  pendingQueuedHookEdits,
} from '../queued-hook-edits';
import { sessionAfterReplacedModel } from '../fresh-session-choice';
import { recordChatModelRecoverySettlement } from '@/lib/composerModelRecoveryTarget';
import {
  isPairedCallTimeout,
  showUnconfirmedPairedChange,
} from '../paired-call-timeout';
import { resolveChatModelChangeHarness } from '@canopy/desktop-shared/lib/chat-model-selection';
import {
  type AgentProviderType,
  type ChatModelChangeNotice,
  type ChatModel,
  type ChatTabPluginSelections,
  getEffectiveSupportedThinkingLevelsForModel,
  getModelDisplayName,
  getExecutionHarnessForModel,
  getProviderForModel,
  getProviderForChatModel,
  isOllamaModel,
  isSupportedOllamaModelEntry,
  modelConfigForProviderSupportsFastMode,
  type ModelRegistrySnapshot,
  normalizeThinkingForProvider,
  pinInheritingAgentModel,
  resolveKnownModel,
  resolveProviderModelConfig,
} from '@canopy/desktop-shared/types';
import { clampModelThinkingLevel } from '@canopy/protocol/thinking';
import { advanceThinkingControlLevel } from '@canopy/ui-shared/lib';
import { isModelBlocked } from '@canopy/desktop-shared/lib/model-policy';
import {
  DEFAULT_CODEX_SPEED,
  codexSpeedFastMode,
  codexSpeedFromFastMode,
  isCodexSpeed,
  readCodexSpeedRecord,
  type CodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  parseOrgGatewayModelId,
  resolveOwnerScopedModelId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import { getWorktreeChatContext, updateCapturedChatTab } from '../context';
import {
  beginLocalCodexSpeedWrite,
  codexSpeedFields,
  tabRequestedCodexSpeed,
} from '../codex-speed';
import {
  billingSeedFields,
  chatTabHasConversationContent,
  isTabAiCreditsRouted,
  resolveTabProviderType,
  resetPersistentForModelChange,
} from '../tab-utils';
import {
  canSwitchChatProvider,
  getPickerLockedHarness,
} from '@/lib/chatProviderLock';
import { hasPendingQuestionForChat } from '@/stores/chat/pending-questions';
import {
  antigravityDefaultScope,
  canDiscoverAntigravityDefault,
  resolvePersistedDefaultChatInterfaceMode,
  resolveProviderDefaults,
  resolveTabDefaults,
} from '../defaults';
import { setRendererLastResolvedLane } from '@/stores/billingLaneRuntime';
import { resolveTabUsageForModel } from '@canopy/desktop-shared/lib/chat-usage-normalization';
import { getPersistedClaudeChatInterfaceMode } from '@/lib/claude-tui-chats';
import { isClaudeTerminalEligibleChatTab } from '@/lib/chat-provider';
import { type ChatTab, type WorktreeChatState } from '../types';
import { useClaudeTerminalStore } from '@/stores/claudeTerminalStore';
import { restartClaudeTerminalForSettingsChange } from '../claudeTerminalPrompt';
import {
  requestTabDiscovery,
  resolveDiscoveryProviderType,
} from '../discovery';
import { parseWorktreeChatKey, splitWorktreeKey, worktreeKey } from '../utils';
import { nextMsgId } from '../ids';
import type { StateCreator } from 'zustand';
import type {
  ChatState,
  ChatModelsSlice,
  ModelRegistryOwnerScope,
} from '../state';
import { isScopeRevisionedLive, waitForChatScopeLive } from './revisioned';
import {
  CHAT_MODEL_FAILED_TITLE,
  CHAT_PLUGINS_FAILED_TITLE,
  CHAT_STATE_COMMAND_FAILED_NOTICE,
  CHAT_STATE_COMMAND_FAILED_TITLE,
} from '../revisioned-copy';
import { withCommandFailedNotice } from '../chat-state-notices';
import { chatScopeKey } from '../revisioned-sync';
import {
  changePairedComputerChatModel,
  setPairedComputerChatMode,
  setPairedComputerChatModelSelectionMode,
  setPairedComputerChatPluginSelections,
  waitForPairedAccountConfirmation,
} from '../paired-computer';
import {
  isPairedAccountUnconfirmed,
  type PairedFenceToken,
} from '../paired-computer/account-generation';
import { mintFenceTokenFor } from '../paired-computer/dispatch-fence';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type { PairedChatModeSetting } from '../paired-computer/translate';
import {
  loadingKeys,
  waitForWorktreeHydration,
  pendingEagerChatCreation,
} from '../hydration';
import { pendingTabCreation } from '../pending-tab-creation';
import {
  chatBackendFor,
  ignoreUnavailable,
  reportUnlessUnavailable,
} from '../backend';
import { isWebCoreScope } from '@/lib/chat-authority';
import { isChatTabInScopingContext } from '@/lib/contextScope';
import { isRendererModelPolicyReadAvailable } from '@/stores/modelPolicyRuntime';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { ChatCommandDisposition } from '../revisioned-commands';
import {
  useWebCoreModelCatalogStore,
  webCoreModelOption,
  webCoreModelProvider,
  webCoreThinkingLevels,
} from '../web-core/model-catalog';
import { pickWebCoreTabModel, webCoreTabModel } from '../web-core';
import { useWebCoreFastModeStore } from '../web-core/fast-mode';

function webCoreModelRunsFastMode(
  projectId: string,
  model: string | undefined,
): boolean {
  return (
    webCoreModelOption(useWebCoreModelCatalogStore.getState(), projectId, model)
      ?.supportsFastMode === true
  );
}

const UNRESOLVED_PROVIDER_ERROR_PREFIX = 'Unknown model provider:';

let nextPersistedModelSyncRequestId = 0;
const persistedModelSyncRequests = new Map<string, number>();

let lastRegistryReconcile:
  | [
      ModelRegistrySnapshot,
      ReadonlySet<string> | undefined,
      ModelRegistryOwnerScope | undefined,
    ]
  | undefined;

const persistedModelSyncKey = (projectId: string, chatId: string): string =>
  `${projectId}/${chatId}`;

function invalidatePersistedModelSync(projectId: string, chatId: string): void {
  persistedModelSyncRequests.delete(persistedModelSyncKey(projectId, chatId));
}

const unresolvedProviderError = (model: ChatModel): string =>
  `${UNRESOLVED_PROVIDER_ERROR_PREFIX} ${model}`;

const clearedUnresolvedProviderError = (
  tab: Pick<ChatTab, 'status' | 'error'>,
): Pick<ChatTab, 'status' | 'error'> | undefined =>
  tab.status === 'error' &&
  tab.error !== null &&
  tab.error.startsWith(UNRESOLVED_PROVIDER_ERROR_PREFIX)
    ? { status: 'idle', error: null }
    : undefined;

interface CloudModelChoice {
  readonly model: ChatModel | undefined;
  readonly providerType: AgentProviderType | undefined;
}

const confirmedCloudModels = new Map<string, CloudModelChoice>();
const cloudModelWrites = new Map<string, Promise<void>>();
const cloudPickOwners = new Map<string, string>();

const MODEL_FAILURE_NOTICE = {
  title: CHAT_MODEL_FAILED_TITLE,
  scope: 'chat',
} as const;

function chatModelFailure(
  state: Pick<ChatState, 'chatStateNotices' | 'worktreeChats'>,
  target: { projectId: string; worktreeId: string; chatId: string },
  reason: string | undefined,
  title: string,
): Partial<ChatState> {
  if (
    state.worktreeChats[worktreeKey(target)]?.tabs.some(
      (tab) => tab.id === target.chatId,
    ) !== true
  )
    return {};
  return withCommandFailedNotice(
    state.chatStateNotices,
    chatScopeKey(target.projectId, target.worktreeId),
    {
      kind: 'command_failed',
      message: reason ?? CHAT_STATE_COMMAND_FAILED_NOTICE,
      title,
      chatId: target.chatId,
    },
  );
}

async function publishPairedModelFailure(
  set: (update: (state: ChatState) => Partial<ChatState>) => void,
  fence: PairedFenceToken,
  target: { projectId: string; worktreeId: string; chatId: string },
  reason: string | undefined,
  title: string = CHAT_MODEL_FAILED_TITLE,
  stillLatest?: () => boolean,
): Promise<void> {
  if (
    isPairedAccountUnconfirmed() &&
    !(await waitForPairedAccountConfirmation())
  )
    return;
  if (!fence.isCurrent()) return;
  if (stillLatest?.() === false) return;
  set((state) => chatModelFailure(state, target, reason, title));
}

const pairedModeAttempts = new Map<string, number>();
let lastPairedModeAttempt = 0;

registerPairedTeardown('paired chat mode attempts', (drops) => {
  for (const key of Array.from(pairedModeAttempts.keys()))
    if (drops(key)) pairedModeAttempts.delete(key);
});

const pairedPluginAttempts = new Map<string, number>();
let lastPairedPluginAttempt = 0;

registerPairedTeardown('paired chat plugin attempts', (drops) => {
  for (const key of Array.from(pairedPluginAttempts.keys()))
    if (drops(key)) pairedPluginAttempts.delete(key);
});

function withoutPairedModeFailure(
  state: Pick<ChatState, 'chatStateNotices'>,
  target: { projectId: string; worktreeId: string; chatId: string },
  title: string = CHAT_STATE_COMMAND_FAILED_TITLE,
): Partial<ChatState> {
  const key = chatScopeKey(target.projectId, target.worktreeId);
  const notice = state.chatStateNotices[key];
  if (
    notice?.kind !== 'command_failed' ||
    notice.chatId !== target.chatId ||
    notice.title !== title
  )
    return {};
  const chatStateNotices = { ...state.chatStateNotices };
  delete chatStateNotices[key];
  return { chatStateNotices };
}

async function sendPairedChatMode(
  set: (update: (state: ChatState) => Partial<ChatState>) => void,
  fence: PairedFenceToken,
  target: { projectId: string; worktreeId: string; chatId: string },
  setting: PairedChatModeSetting,
): Promise<void> {
  const attemptKey = `${chatScopeKey(target.projectId, target.worktreeId)}/${target.chatId}`;
  lastPairedModeAttempt += 1;
  const attempt = lastPairedModeAttempt;
  pairedModeAttempts.set(attemptKey, attempt);
  let reason: string | undefined;
  let taken = false;
  let unconfirmed = false;
  try {
    const result = await setPairedComputerChatMode(fence, {
      ...target,
      setting,
    });
    taken =
      result.outcome === 'applied' || result.outcome === 'already_applied';
    if (typeof result.reason === 'string') reason = result.reason;
  } catch (error) {
    unconfirmed = isPairedCallTimeout(error);
    reportClientAppError(error, { source: 'chat_mode.paired_change' });
  }
  const latest = (): boolean => pairedModeAttempts.get(attemptKey) === attempt;
  if (!latest()) return;
  if (unconfirmed) {
    pairedModeAttempts.delete(attemptKey);
    void showUnconfirmedPairedChange(fence, target);
    return;
  }
  if (taken) {
    pairedModeAttempts.delete(attemptKey);
    set((state) => withoutPairedModeFailure(state, target));
    return;
  }
  await publishPairedModelFailure(
    set,
    fence,
    target,
    reason,
    CHAT_STATE_COMMAND_FAILED_TITLE,
    latest,
  );
  if (latest()) pairedModeAttempts.delete(attemptKey);
}

export const createModelsSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatModelsSlice
> = (set, get) => ({
  pendingModelChanges: {},
  pendingModelSelectionModes: {},
  modelDefaults: null,

  loadModelDefaults: async (): Promise<void> => {
    const prefs = await window.api.loadPreferences();
    get().applyModelDefaults(prefs);
    get().applyDeferredToolsDefaults(prefs);
  },

  applyModelDefaults: (prefs): void => {
    set({
      modelDefaults: {
        chatProvider: prefs.defaultChatProvider,
        chatModelByProvider: prefs.defaultChatModelByProvider,
        worktreeProvider: prefs.defaultWorktreeProvider,
        worktreeModelByProvider: prefs.defaultWorktreeModelByProvider,
        defaultChatInterfaceMode: prefs.defaultChatInterfaceMode,
        defaultStandaloneChatInterfaceMode:
          prefs.defaultStandaloneChatInterfaceMode,
        defaultAppAdvisorInterfaceMode: prefs.defaultAppAdvisorInterfaceMode,
        appAdvisorModel: prefs.appAdvisorModel,
        appAdvisorThinkingLevel: prefs.appAdvisorThinkingLevel,
        defaultBotProvider: prefs.defaultBotProvider,
        defaultBotModelByProvider: prefs.defaultBotModelByProvider,
        codexFastModeDefaultEnabled: prefs.codexFastModeDefaultEnabled,
        modelConfigDefaultsByProvider: prefs.providerModelConfigDefaults,
        billingFramework: prefs.lastChatBillingFramework,
        lastResolvedLaneByScope: prefs.lastResolvedDefaultLaneByScope,
      },
    });
    setRendererLastResolvedLane(prefs.lastResolvedDefaultLane);
  },

  ensureModelDefaultsLoaded: async (): Promise<ChatState['modelDefaults']> => {
    let modelDefaults = get().modelDefaults;
    if (!modelDefaults) {
      try {
        await get().loadModelDefaults();
        modelDefaults = get().modelDefaults;
      } catch {}
    }
    return modelDefaults;
  },

  settleAntigravityDefault: async (projectId): Promise<boolean | null> => {
    const defaults = await get().ensureModelDefaultsLoaded();
    if (!canDiscoverAntigravityDefault(projectId, defaults)) return false;
    const scope = antigravityDefaultScope(projectId, defaults);
    if (!scope) return false;

    try {
      if (!isChatTabInScopingContext(projectId, undefined, false)) return null;
      await window.api.loadPreferences({ awaitAntigravityDefault: scope });
      const { useModelCatalogStore } =
        await import('@/stores/modelCatalogStore');
      const catalog = useModelCatalogStore.getState();
      const [snapshot] = await Promise.all([
        window.api.getModelRegistry(),
        catalog.refreshPolicy(),
      ]);
      if (
        !isRendererModelPolicyReadAvailable() ||
        !isChatTabInScopingContext(projectId, undefined, false)
      )
        return null;
      catalog.hydrate(snapshot);
      return true;
    } catch (error: unknown) {
      reportClientAppError(error, { source: 'chat_model.antigravity_default' });
      return null;
    }
  },

  setModel: (model: ChatModel, target): void => {
    void get().setModelAndWait(model, target);
  },

  syncPersistedTabModel: async (
    projectId: string,
    chatId: string,
  ): Promise<boolean> => {
    const hydratedKey = Object.keys(get().worktreeChats).find((key) => {
      const selection = parseWorktreeChatKey(key);
      if (!selection || selection.projectId !== projectId) return false;
      return (
        get().worktreeChats[key]?.tabs.some((tab) => tab.id === chatId) === true
      );
    });
    if (!hydratedKey) return false;
    const selection = parseWorktreeChatKey(hydratedKey);
    if (!selection) return false;

    const syncKey = persistedModelSyncKey(projectId, chatId);
    const requestId = ++nextPersistedModelSyncRequestId;
    persistedModelSyncRequests.set(syncKey, requestId);
    try {
      const file = await chatBackendFor(selection)
        .chat.loadTabs({
          projectId: selection.projectId,
          worktreeId: selection.worktreeId,
        })
        .catch(ignoreUnavailable);
      if (file === undefined) return false;
      if (persistedModelSyncRequests.get(syncKey) !== requestId) return false;
      const persisted = file.tabs.find((tab) => tab.id === chatId);
      if (!persisted?.model) return false;

      const context = getWorktreeChatContext(get(), {
        projectId: selection.projectId,
        worktreeId: selection.worktreeId,
        chatId,
      });
      if (!context?.activeTab || context.activeTab.kind === 'file')
        return false;

      const providerType =
        persisted.providerType ?? getProviderForModel(persisted.model);
      const nextProviderType = providerType ?? context.activeTab.providerType;
      const nextExecutionHarness =
        persisted.executionHarness ?? context.activeTab.executionHarness;
      if (
        context.activeTab.model === persisted.model &&
        context.activeTab.providerType === nextProviderType &&
        context.activeTab.executionHarness === nextExecutionHarness
      ) {
        return false;
      }

      set((state) =>
        updateCapturedChatTab(state, context, (tab) => ({
          ...tab,
          ...(nextProviderType &&
            resetPersistentForModelChange(
              tab,
              persisted.model,
              nextProviderType,
              persisted.modelConfig?.thinkingLevel ?? persisted.thinkingLevel,
            )),
          model: persisted.model,
          ...(nextProviderType ? { providerType: nextProviderType } : {}),
          ...(nextExecutionHarness
            ? { executionHarness: nextExecutionHarness }
            : {}),
        })),
      );
      return true;
    } finally {
      if (persistedModelSyncRequests.get(syncKey) === requestId) {
        persistedModelSyncRequests.delete(syncKey);
      }
    }
  },

  setModelAndWait: async (
    requestedModel: ChatModel,
    target,
    executionHarness,
    billingFramework,
    options,
  ): Promise<boolean> => {
    if (options?.isStillWanted?.() === false) return false;
    const pendingContext = getWorktreeChatContext(get(), target);
    if (!pendingContext) return false;
    const pairedFence = mintFenceTokenFor(pendingContext.selection.projectId);
    const capturedTarget = {
      ...pendingContext.selection,
      chatId: pendingContext.chatId,
    };
    const requestKey = `${pendingContext.key}/${pendingContext.chatId}`;
    const requestId = nextMsgId();
    const pendingRequest = {
      requestId,
      model: requestedModel,
      repair:
        pendingContext.activeTab !== undefined &&
        leftoverHarnessOf(pendingContext.activeTab) !== undefined,
    };
    const isCurrentRequest = (): boolean =>
      get().pendingModelChanges[requestKey]?.requestId === requestId;
    set((state) => ({
      pendingModelChanges: {
        ...state.pendingModelChanges,
        [requestKey]: pendingRequest,
      },
    }));
    try {
      const eagerCreation = pendingEagerChatCreation(capturedTarget);
      if (eagerCreation && !(await eagerCreation)) return false;
      if (loadingKeys.has(pendingContext.key)) {
        await waitForWorktreeHydration(pendingContext.key);
        await get().ensureWorktreeHasChatTab(pendingContext.selection);
      }
      const creation = pendingTabCreation(
        pendingContext.selection.projectId,
        pendingContext.selection.worktreeId,
        pendingContext.chatId,
      );
      if (creation && (await creation) !== 'accepted') return false;
      if (!isCurrentRequest() || options?.isStillWanted?.(requestId) === false)
        return false;
      const context = getWorktreeChatContext(get(), capturedTarget);
      if (!context?.activeTab) return false;
      const { selection: sel, key, chatId, activeTab: currentTab } = context;
      if (currentTab?.kind === 'file') return false;
      if (isWebCoreScope(sel.projectId)) {
        const option = webCoreModelOption(
          useWebCoreModelCatalogStore.getState(),
          sel.projectId,
          requestedModel,
        );
        if (option === undefined) return false;
        const providerType = webCoreModelProvider(option);
        const show = (choice: CloudModelChoice): void =>
          set((state) =>
            updateCapturedChatTab(state, context, (shown) => ({
              ...shown,
              model: choice.model,
              providerType: choice.providerType,
            })),
          );
        if (!confirmedCloudModels.has(requestKey))
          confirmedCloudModels.set(requestKey, {
            model: currentTab.model,
            providerType: currentTab.providerType,
          });
        show({ model: requestedModel, providerType });
        cloudPickOwners.set(requestKey, requestId);
        const ownsPick = (): boolean =>
          cloudPickOwners.get(requestKey) === requestId;
        pickWebCoreTabModel(
          { ...sel, chatId },
          { model: requestedModel, providerType },
        );
        const previous = cloudModelWrites.get(requestKey) ?? Promise.resolve();
        let release = (): void => undefined;
        const write = previous.then(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
        cloudModelWrites.set(requestKey, write);
        try {
          await previous;
          let outcome: ChatCommandDisposition | null = null;
          if (ownsPick()) {
            outcome = await get().dispatchChatCommand(
              sel,
              {
                type: 'chat.set_model',
                tabId: chatId,
                model: requestedModel,
                providerType,
              },
              { callerReportsFailure: true },
            );
            if (outcome === 'accepted')
              confirmedCloudModels.set(requestKey, {
                model: requestedModel,
                providerType,
              });
          }
          if (!ownsPick()) return outcome === 'accepted';
          const confirmed = confirmedCloudModels.get(requestKey);
          confirmedCloudModels.delete(requestKey);
          const runs = webCoreTabModel({ ...sel, chatId });
          if (runs !== undefined) show(runs);
          else if (outcome !== 'accepted' && confirmed !== undefined)
            show(confirmed);
          return outcome === 'accepted';
        } finally {
          release();
          if (cloudModelWrites.get(requestKey) === write)
            cloudModelWrites.delete(requestKey);
          if (ownsPick()) {
            cloudPickOwners.delete(requestKey);
            pickWebCoreTabModel({ ...sel, chatId }, null);
          }
        }
      }
      if (pairedFence !== undefined) {
        if (options?.isStillWanted?.(requestId) === false) return false;
        let accepted: boolean;
        try {
          accepted = await changePairedComputerChatModel(pairedFence, {
            projectId: sel.projectId,
            worktreeId: sel.worktreeId,
            chatId,
            model: requestedModel,
            ...(executionHarness ? { executionHarness } : {}),
            providerSwitchConfirmed: options?.switchesProvider === true,
          });
        } catch (error) {
          reportClientAppError(error, { source: 'chat_model.paired_change' });
          if (isPairedCallTimeout(error)) {
            if (isCurrentRequest()) {
              void showUnconfirmedPairedChange(pairedFence, { ...sel, chatId });
              options?.onUnconfirmed?.();
            }
            return false;
          }
          accepted = false;
        }
        if (!accepted && isCurrentRequest())
          await publishPairedModelFailure(
            set,
            pairedFence,
            { ...sel, chatId },
            undefined,
          );
        return accepted && isCurrentRequest();
      }
      const model = pinInheritingAgentModel(
        requestedModel,
        resolveTabDefaults(sel.projectId, get().modelDefaults).model,
      );
      const selectedHarness = resolveChatModelChangeHarness(
        currentTab,
        model,
        executionHarness,
      );
      const newProviderType = getProviderForChatModel(model, selectedHarness);
      if (!newProviderType) {
        set((state) =>
          updateCapturedChatTab(state, context, (tab) => ({
            ...tab,
            status: 'error',
            error: unresolvedProviderError(model),
          })),
        );
        return false;
      }
      const previousProviderType = currentTab
        ? (currentTab.providerType ??
          (currentTab.model
            ? (getProviderForModel(currentTab.model) ?? newProviderType)
            : newProviderType))
        : newProviderType;
      const currentTabHasContent = chatTabHasConversationContent(currentTab);
      const shouldCleanupEmptyClaudeTerminal =
        previousProviderType === 'claude' &&
        newProviderType !== 'claude' &&
        currentTab !== undefined &&
        !currentTabHasContent;

      if (
        options?.switchesProvider === true &&
        !canSwitchChatProvider(
          {
            ...currentTab,
            hasUnansweredQuestion: hasPendingQuestionForChat(
              get().pendingQuestions,
              sel.projectId,
              sel.worktreeId,
              chatId,
            ),
          },
          newProviderType,
          sel.projectId,
        ).ok
      )
        return false;

      if (options?.isStillWanted?.(requestId) === false) return false;
      return await chatBackendFor(sel)
        .chat.changeModel({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId,
          model,
          ...(options?.switchesProvider === true
            ? { providerSwitchConfirmed: true }
            : {
                lockedHarness: getPickerLockedHarness(
                  currentTab,
                  newProviderType,
                ),
              }),
          ...(executionHarness ? { executionHarness } : {}),
          ...(options?.notice ? { notice: options.notice } : {}),
        })
        .catch((error: unknown) => {
          reportClientAppError(error, { source: 'chat_model.local_change' });
          return false;
        })
        .then(async (accepted: boolean) => {
          if (!isCurrentRequest()) return false;
          if (!accepted) {
            if (
              newProviderType === 'codex' &&
              leftoverHarnessOf(currentTab) !== undefined
            )
              set((state) =>
                chatModelFailure(
                  state,
                  { ...sel, chatId },
                  'If a turn is running, wait for it to finish and try again.',
                  CHAT_MODEL_FAILED_TITLE,
                ),
              );
            return false;
          }
          const selectedBilling = billingFramework
            ? {
                aiCreditsRouting: undefined,
                subscriptionBillingOverride: undefined,
                ...billingSeedFields(billingFramework),
                billingExplicitlyChosen: true,
              }
            : {};
          invalidatePersistedModelSync(sel.projectId, chatId);
          set((state) =>
            updateCapturedChatTab(state, context, (t) => {
              const providerChanged = previousProviderType !== newProviderType;
              const perProviderDefault = providerChanged
                ? resolveProviderDefaults(
                    sel.projectId,
                    state.modelDefaults,
                    newProviderType,
                  ).thinkingLevel
                : undefined;
              const selectionHarness =
                resolveChatModelChangeHarness(t, model, executionHarness) ??
                newProviderType;
              const baseLevel = perProviderDefault ?? t.thinkingLevel;
              const thinkingLevel = normalizeThinkingForProvider(
                baseLevel,
                selectionHarness,
              );
              const tabIsFresh = !chatTabHasConversationContent(t);
              const switchedIntoClaude =
                providerChanged && newProviderType === 'claude';
              const defaultInterfaceMode =
                resolvePersistedDefaultChatInterfaceMode(
                  sel.projectId,
                  state.modelDefaults,
                );
              const nextInterfaceMode =
                switchedIntoClaude &&
                tabIsFresh &&
                defaultInterfaceMode !== undefined
                  ? defaultInterfaceMode
                  : t.interfaceMode;
              const leavingCodex =
                providerChanged && previousProviderType === 'codex';
              const enteringCodex =
                providerChanged && newProviderType === 'codex';
              const restoredSpeed = enteringCodex
                ? t.retainedCodexSpeed
                : undefined;
              const requestedSpeed: CodexSpeed | undefined =
                restoredSpeed ??
                (providerChanged && !t.fastModeExplicit
                  ? (readCodexSpeedRecord(
                      state.modelDefaults?.modelConfigDefaultsByProvider?.[
                        newProviderType
                      ],
                    ) ?? DEFAULT_CODEX_SPEED)
                  : undefined);
              const nextModelConfig =
                resetPersistentForModelChange(
                  t,
                  model,
                  selectionHarness,
                  perProviderDefault,
                )?.modelConfig ??
                resolveProviderModelConfig(
                  selectionHarness,
                  {
                    thinkingLevel,
                    modelConfig:
                      requestedSpeed === undefined
                        ? t.modelConfig
                        : {
                            ...t.modelConfig,
                            ...codexSpeedFields(requestedSpeed),
                          },
                  },
                  state.modelDefaults?.modelConfigDefaultsByProvider,
                );
              const nextTab: ChatTab = {
                ...t,
                ...selectedBilling,
                ...clearedUnresolvedProviderError(t),
                model,
                providerType: newProviderType,
                thinkingLevel: nextModelConfig.thinkingLevel,
                modelConfig: nextModelConfig,
                codexFastModeEnabled: nextModelConfig.fastMode,
                modelExplicitlyChosen: true,
                usage: resolveTabUsageForModel(
                  t.usage,
                  model,
                  isTabAiCreditsRouted({ ...t, model, ...selectedBilling }),
                  selectionHarness === 'ollama' ? undefined : selectionHarness,
                ),
              };
              if (
                newProviderType === 'codex' &&
                leftoverHarnessOf(t) !== undefined
              )
                delete nextTab.modelSelectionMode;
              if (
                newProviderType === 'cursor' ||
                newProviderType === 'copilot' ||
                newProviderType === 'opencode'
              ) {
                delete nextTab.aiCreditsRouting;
                delete nextTab.subscriptionBillingOverride;
                delete nextTab.billingExplicitlyChosen;
              }
              if (leavingCodex) {
                if (resolveTabProviderType(t) === 'codex') {
                  if (t.fastModeExplicit) {
                    nextTab.retainedCodexSpeed = tabRequestedCodexSpeed(t);
                  } else {
                    delete nextTab.retainedCodexSpeed;
                  }
                }
              } else if (enteringCodex) {
                delete nextTab.retainedCodexSpeed;
                if (restoredSpeed !== undefined)
                  nextTab.fastModeExplicit = true;
              }
              const persistedInterfaceMode = isClaudeTerminalEligibleChatTab({
                model,
                providerType: newProviderType,
              })
                ? getPersistedClaudeChatInterfaceMode(nextInterfaceMode)
                : undefined;
              if (persistedInterfaceMode) {
                nextTab.interfaceMode = persistedInterfaceMode;
              } else {
                delete nextTab.interfaceMode;
              }
              if (selectionHarness === 'opencode') {
                nextTab.executionHarness = 'opencode';
                nextTab.executionHarnessExplicitlyChosen = true;
              } else if (
                tabIsFresh ||
                leftoverHarnessOf(t) !== undefined ||
                (providerChanged &&
                  resolveTabProviderType(t) !== newProviderType)
              ) {
                if (executionHarness) {
                  nextTab.executionHarness = executionHarness;
                  nextTab.executionHarnessExplicitlyChosen = true;
                } else if (
                  t.model !== model ||
                  !t.executionHarnessExplicitlyChosen
                ) {
                  delete nextTab.executionHarness;
                  delete nextTab.executionHarnessExplicitlyChosen;
                }
              }
              if (providerChanged && tabIsFresh) {
                delete nextTab.sdkSessionId;
                delete nextTab.claudeForkSessionOnNextSend;
                delete nextTab.claudeTerminal;
                delete nextTab.lastTurnWasResumeAttempt;
              }
              recordChatModelRecoverySettlement(pendingRequest, t, nextTab);
              return nextTab;
            }),
          );
          if (shouldCleanupEmptyClaudeTerminal) {
            void useClaudeTerminalStore
              .getState()
              .cleanup(sel.projectId, sel.worktreeId, chatId, 'provider-switch')
              .catch(() => undefined);
          } else {
            void restartClaudeTerminalForSettingsChange(sel, chatId).catch(
              () => undefined,
            );
          }

          const updatedTab = get().worktreeChats[key]?.tabs.find(
            (t) => t.id === chatId,
          );
          if (!isCurrentRequest()) return false;
          if (
            updatedTab &&
            isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)
          ) {
            const command = {
              type: 'chat.patch_tab_settings',
              tabId: chatId,
              patch: {
                model,
                providerType: newProviderType,
                modelExplicitlyChosen: true,
                modelConfig: updatedTab.modelConfig,
                thinkingLevel: updatedTab.thinkingLevel,
                codexFastModeEnabled: updatedTab.codexFastModeEnabled ?? null,
                interfaceMode: updatedTab.interfaceMode ?? null,
                ...(billingFramework
                  ? {
                      billingExplicitlyChosen: true,
                      aiCreditsRouting: updatedTab.aiCreditsRouting ?? null,
                      subscriptionBillingOverride:
                        updatedTab.subscriptionBillingOverride ?? false,
                    }
                  : {}),
                ...(newProviderType === 'cursor' ||
                newProviderType === 'copilot' ||
                newProviderType === 'opencode'
                  ? {
                      aiCreditsRouting: null,
                      subscriptionBillingOverride: false,
                      billingExplicitlyChosen: false,
                    }
                  : {}),
              },
            } as const;
            const commandOptions = {
              acceptNotFound: !currentTabHasContent,
              quietIfUnavailable: true,
              failureNotice: MODEL_FAILURE_NOTICE,
            } as const;
            let disposition = await get().dispatchChatCommand(
              sel,
              command,
              commandOptions,
            );
            if (
              isCurrentRequest() &&
              (disposition === 'transport_failed' ||
                disposition === 'conflict') &&
              (await waitForChatScopeLive(sel.projectId, sel.worktreeId))
            ) {
              if (!isCurrentRequest()) return false;
              disposition = await get().dispatchChatCommand(
                sel,
                command,
                commandOptions,
              );
            }
            if (disposition === 'accepted') {
              get().dismissChatStateNotice(
                sel.projectId,
                sel.worktreeId,
                chatId,
                'command_succeeded',
              );
            } else if (billingFramework) {
              return false;
            }
          }
          if (!isCurrentRequest()) return false;
          if (billingFramework)
            get().rememberBillingFramework(billingFramework);
          const failureId = currentTab.provisionalFirstSend?.failure?.failureId;
          if (failureId) {
            set((state) =>
              updateCapturedChatTab(state, context, (tab) => {
                const record = tab.provisionalFirstSend;
                if (
                  record?.phase !== 'failed' ||
                  record.failure?.failureId !== failureId
                )
                  return tab;
                return {
                  ...tab,
                  provisionalFirstSend: {
                    ...record,
                    failure: {
                      ...record.failure,
                      recoveryModelSelectionAccepted: true,
                    },
                  },
                };
              }),
            );
          }
          requestTabDiscovery({
            projectId: sel.projectId,
            worktreeId: sel.worktreeId,
            chatId,
            pluginSelections: updatedTab?.pluginSelections,
            providerType: resolveDiscoveryProviderType(updatedTab),
          });
          return true;
        })
        .catch((error: unknown) => {
          reportClientAppError(error, { source: 'chat_model.change' });
          return false;
        });
    } finally {
      if (isCurrentRequest()) {
        set((state) => {
          const pendingModelChanges = { ...state.pendingModelChanges };
          delete pendingModelChanges[requestKey];
          return { pendingModelChanges };
        });
      }
    }
  },

  reconcileLoadedTabsWithModelRegistry: (): void => {
    if (lastRegistryReconcile)
      get().reconcileModelRegistry(...lastRegistryReconcile);
  },

  reconcileModelRegistry: (
    snapshot: ModelRegistrySnapshot,
    modelPolicy?: ReadonlySet<string>,
    ownerScope?: ModelRegistryOwnerScope,
  ): void => {
    lastRegistryReconcile = [snapshot, modelPolicy, ownerScope];
    const owner = ownerScope?.owner;
    const blockedByLabel = ownerScope?.organizationName ?? 'Your organization';
    const routedModelIds = new Set(
      (snapshot.gatewayRoutes ?? []).map((route) => route.modelId),
    );
    const ownerOrganizationId =
      owner?.kind === 'organization'
        ? normalizeUuid(owner.organizationId)
        : null;
    const foreignOrgRouteIds = new Set(
      owner === undefined
        ? []
        : (snapshot.gatewayRoutes ?? [])
            .filter(
              (route) =>
                route.origin === 'org-gateway' &&
                (ownerOrganizationId === null ||
                  normalizeUuid(route.organizationId) !== ownerOrganizationId),
            )
            .map((route) => route.modelId),
    );
    const enforcingOrganizationIds = new Set(
      (ownerScope?.gatewayEnforcingOrganizationIds ?? []).flatMap((id) => {
        const normalized = normalizeUuid(id);
        return normalized ? [normalized] : [];
      }),
    );
    const enforcedOwnerGatewayRouteIds =
      ownerScope?.gatewayEnforced === true
        ? new Set(
            (snapshot.gatewayRoutes ?? [])
              .filter((route) => {
                if (route.origin !== 'org-gateway') return false;
                const routeOrganizationId = normalizeUuid(route.organizationId);
                if (routeOrganizationId === null) return false;
                if (ownerOrganizationId !== null) {
                  return routeOrganizationId === ownerOrganizationId;
                }
                return (
                  enforcingOrganizationIds.size === 0 ||
                  enforcingOrganizationIds.has(routeOrganizationId)
                );
              })
              .map((route) => route.modelId),
          )
        : null;
    const availableOllamaModelSet = new Set(
      snapshot.ollama
        .filter((entry) => isSupportedOllamaModelEntry(entry))
        .map((entry) => entry.id),
    );
    const policy = modelPolicy;
    const firstAllowedModel: ChatModel | undefined =
      policy && policy.size > 0
        ? [
            ...snapshot.claude,
            ...snapshot.codex,
            ...(snapshot.aiGatewayModels ?? []),
          ]
            .map((entry) => entry.id)
            .find(
              (id) =>
                !foreignOrgRouteIds.has(id) &&
                (enforcedOwnerGatewayRouteIds === null ||
                  enforcedOwnerGatewayRouteIds.has(id)) &&
                !isModelBlocked(id, policy),
            )
        : undefined;
    const resolveSnapshotHarness = (
      model: ChatModel,
      providerType: AgentProviderType,
    ):
      | 'claude'
      | 'codex'
      | 'cursor'
      | 'copilot'
      | 'antigravity'
      | 'opencode'
      | undefined =>
      snapshot.harnessAssignments?.assignments.find(
        (assignment) => assignment.modelId === model,
      )?.harness ??
      snapshot.aiGatewayModels?.find((entry) => entry.id === model)
        ?.recommendedHarness ??
      getExecutionHarnessForModel(model) ??
      (providerType === 'claude' || providerType === 'codex'
        ? providerType
        : undefined);
    const pendingDiscovery: Array<{
      projectId: string;
      worktreeId: string;
      chatId: string;
      pluginSelections?: ChatTabPluginSelections;
      providerType?: AgentProviderType;
      model: ChatModel;
      notice?: ChatModelChangeNotice;
      revertTo?: Pick<ChatTab, 'model' | 'providerType' | 'executionHarness'> &
        Partial<
          Pick<
            ChatTab,
            'thinkingLevel' | 'modelConfig' | 'codexFastModeEnabled'
          >
        >;
      executionHarness?: ChatTab['executionHarness'];
    }> = [];

    set((state) => {
      let changed = false;
      const nextChats: Record<string, WorktreeChatState> = {};

      for (const [key, worktreeChat] of Object.entries(state.worktreeChats)) {
        const { projectId, worktreeId } = splitWorktreeKey(key);
        let worktreeChanged = false;
        const tabs = worktreeChat.tabs.map((tab) => {
          if (
            tab.executionHarness === 'opencode' ||
            tab.providerType === 'opencode'
          )
            return tab;
          const hasConversationContent = chatTabHasConversationContent(tab);
          const protectedLocalSelection =
            tab.model !== undefined &&
            isOllamaModel(tab.model) &&
            (hasConversationContent || tab.modelExplicitlyChosen === true);
          const inOwnerScope =
            ownerScope === undefined ||
            ownerScope.isTabInOwnerScope(
              projectId,
              tab.executionContext,
              hasConversationContent,
            );
          const registeredModel = tab.model
            ? resolveKnownModel(tab.model)
            : undefined;
          const scopedSource =
            registeredModel === undefined
              ? (parseOrgGatewayModelId(tab.model)?.modelId ?? tab.model)
              : tab.model;
          const hostedOrPackage =
            registeredModel !== undefined &&
            parseOrgGatewayModelId(registeredModel) === undefined;
          const scopedModel =
            inOwnerScope &&
            scopedSource &&
            (ownerScope?.gatewayEnforced === true ||
              (!hostedOrPackage && registeredModel !== tab.model))
              ? resolveOwnerScopedModelId(scopedSource, owner)
              : tab.model;
          if (
            !protectedLocalSelection &&
            tab.status !== 'streaming' &&
            scopedModel &&
            scopedModel !== tab.model &&
            parseOrgGatewayModelId(scopedModel) !== undefined &&
            routedModelIds.has(scopedModel) &&
            !(policy && isModelBlocked(scopedModel, policy))
          ) {
            const scopedProviderType = getProviderForChatModel(
              scopedModel,
              tab.executionHarness,
            );
            if (scopedProviderType) {
              const scopedHarness =
                tab.executionHarness !== undefined &&
                scopedProviderType === tab.executionHarness
                  ? tab.executionHarness
                  : resolveSnapshotHarness(scopedModel, scopedProviderType);
              const reset = resetPersistentForModelChange(
                tab,
                scopedModel,
                scopedProviderType,
              );
              worktreeChanged = true;
              pendingDiscovery.push({
                projectId,
                worktreeId,
                chatId: tab.id,
                pluginSelections: tab.pluginSelections,
                providerType: scopedProviderType,
                model: scopedModel,
                ...(scopedHarness && { executionHarness: scopedHarness }),
                revertTo: {
                  ...(reset && {
                    thinkingLevel: tab.thinkingLevel,
                    modelConfig: tab.modelConfig,
                    codexFastModeEnabled: tab.codexFastModeEnabled,
                  }),
                  model: tab.model,
                  providerType: tab.providerType,
                  executionHarness: tab.executionHarness,
                },
              });
              return {
                ...tab,
                ...clearedUnresolvedProviderError(tab),
                ...reset,
                model: scopedModel,
                providerType: scopedProviderType,
                executionHarness: scopedHarness,
              };
            }
          }
          if (
            !protectedLocalSelection &&
            inOwnerScope &&
            firstAllowedModel &&
            policy &&
            tab.model &&
            isModelBlocked(tab.model, policy)
          ) {
            const nextProviderType =
              getProviderForModel(firstAllowedModel) ??
              snapshot.aiGatewayModels?.find(
                (entry) => entry.id === firstAllowedModel,
              )?.recommendedHarness;
            if (!nextProviderType) {
              worktreeChanged = true;
              return {
                ...tab,
                status: 'error' as const,
                error: unresolvedProviderError(firstAllowedModel),
              };
            }
            const nextHarness = resolveSnapshotHarness(
              firstAllowedModel,
              nextProviderType,
            );
            const notice: ChatModelChangeNotice = {
              id: nextMsgId(),
              timestamp: Date.now(),
              text: `${blockedByLabel} blocked ${getModelDisplayName(tab.model)}, so this chat switched to ${getModelDisplayName(firstAllowedModel)}.`,
            };
            worktreeChanged = true;
            pendingDiscovery.push({
              projectId,
              worktreeId,
              chatId: tab.id,
              pluginSelections: tab.pluginSelections,
              providerType: nextProviderType,
              model: firstAllowedModel,
              notice,
            });
            return {
              ...tab,
              ...clearedUnresolvedProviderError(tab),
              messages: [
                ...tab.messages,
                {
                  id: notice.id,
                  role: 'system' as const,
                  timestamp: notice.timestamp,
                  blocks: [
                    {
                      type: 'text' as const,
                      text: notice.text,
                    },
                  ],
                },
              ],
              model: firstAllowedModel,
              providerType: nextProviderType,
              executionHarness: nextHarness,
              thinkingLevel: normalizeThinkingForProvider(
                tab.thinkingLevel,
                nextProviderType,
              ),
              ...resetPersistentForModelChange(
                tab,
                firstAllowedModel,
                nextProviderType,
                resolveProviderDefaults(
                  projectId,
                  state.modelDefaults,
                  nextProviderType,
                ).thinkingLevel,
              ),
              ...sessionAfterReplacedModel(tab, {
                providerType: nextProviderType,
                executionHarness: nextHarness,
              }),
              usage: resolveTabUsageForModel(
                tab.usage,
                firstAllowedModel,
                isTabAiCreditsRouted({ ...tab, model: firstAllowedModel }),
              ),
            };
          }

          if (!tab.model || !isOllamaModel(tab.model)) {
            const cleared = clearedUnresolvedProviderError(tab);
            if (cleared && tab.model && getProviderForModel(tab.model)) {
              worktreeChanged = true;
              return { ...tab, ...cleared };
            }
            return tab;
          }
          if (availableOllamaModelSet.has(tab.model)) {
            const cleared = clearedUnresolvedProviderError(tab);
            if (cleared) {
              worktreeChanged = true;
              return { ...tab, ...cleared };
            }
            return tab;
          }
          return tab;
        });

        if (worktreeChanged) {
          const updated = { ...worktreeChat, tabs };
          nextChats[key] = updated;
          changed = true;
        } else {
          nextChats[key] = worktreeChat;
        }
      }

      if (!changed) {
        return state;
      }

      return {
        worktreeChats: nextChats,
      };
    });

    for (const change of pendingDiscovery) {
      const { revertTo } = change;
      const revert = (): void => {
        if (!revertTo) return;
        set((state) => {
          const key = worktreeKey(change);
          const worktreeChat = state.worktreeChats[key];
          if (
            !worktreeChat?.tabs.some(
              (tab) => tab.id === change.chatId && tab.model === change.model,
            )
          )
            return state;
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: {
                ...worktreeChat,
                tabs: worktreeChat.tabs.map((tab) =>
                  tab.id === change.chatId ? { ...tab, ...revertTo } : tab,
                ),
              },
            },
          };
        });
      };
      void chatBackendFor(change)
        .chat.changeModel({
          projectId: change.projectId,
          worktreeId: change.worktreeId,
          chatId: change.chatId,
          model: change.model,
          notice: change.notice,
          ...(change.executionHarness && {
            executionHarness: change.executionHarness,
          }),
        })
        .then((accepted) => {
          if (!accepted) revert();
        }, revert);

      requestTabDiscovery({
        projectId: change.projectId,
        worktreeId: change.worktreeId,
        chatId: change.chatId,
        pluginSelections: change.pluginSelections,
        providerType: change.providerType,
      });
    }
  },

  applyModelConfigDefaults: (defaults): void => {
    set((state) => {
      const nextDefaults = {
        ...(state.modelDefaults?.modelConfigDefaultsByProvider ?? {}),
        ...defaults,
      };
      const nextChats: Record<string, WorktreeChatState> = {};
      let changed = false;

      for (const [key, worktreeChat] of Object.entries(state.worktreeChats)) {
        const nextTabs = worktreeChat.tabs.map((tab) => {
          if (tab.kind === 'file' || tab.fastModeExplicit) return tab;
          const provider =
            tab.providerType ??
            (tab.model ? getProviderForModel(tab.model) : undefined);
          if (!provider) return tab;
          const defaultSpeed =
            readCodexSpeedRecord(nextDefaults[provider]) ?? DEFAULT_CODEX_SPEED;
          const modelConfig = resolveProviderModelConfig(
            provider,
            {
              thinkingLevel: tab.thinkingLevel,
              modelConfig: {
                ...tab.modelConfig,
                ...codexSpeedFields(defaultSpeed),
              },
            },
            nextDefaults,
          );
          if (
            modelConfig.speed === tab.modelConfig.speed &&
            modelConfig.fastMode === tab.modelConfig.fastMode &&
            modelConfig.thinkingLevel === tab.modelConfig.thinkingLevel
          ) {
            return tab;
          }
          changed = true;
          return {
            ...tab,
            thinkingLevel: modelConfig.thinkingLevel,
            modelConfig,
            codexFastModeEnabled: modelConfig.fastMode,
          };
        });
        nextChats[key] =
          nextTabs === worktreeChat.tabs
            ? worktreeChat
            : { ...worktreeChat, tabs: nextTabs };
      }

      return {
        modelDefaults: state.modelDefaults
          ? {
              ...state.modelDefaults,
              modelConfigDefaultsByProvider: nextDefaults,
            }
          : state.modelDefaults,
        ...(changed ? { worktreeChats: nextChats } : {}),
      };
    });
  },

  setPairedChatPluginSelections: async (
    target,
    selections,
    shown,
  ): Promise<void> => {
    const fence = mintFenceTokenFor(target.projectId);
    if (fence === undefined) throw new Error('Not a paired computer chat.');
    const attemptKey = `${chatScopeKey(target.projectId, target.worktreeId)}/${target.chatId}`;
    lastPairedPluginAttempt += 1;
    const attempt = lastPairedPluginAttempt;
    pairedPluginAttempts.set(attemptKey, attempt);
    const latest = (): boolean =>
      pairedPluginAttempts.get(attemptKey) === attempt;
    let reason: string | undefined;
    let taken = false;
    try {
      const result = await setPairedComputerChatPluginSelections(fence, {
        ...target,
        selections,
        shown,
      });
      taken =
        result.outcome === 'applied' || result.outcome === 'already_applied';
      if (typeof result.reason === 'string') reason = result.reason;
    } catch (error) {
      reportClientAppError(error, { source: 'chat_plugins.paired_save' });
    }
    if (taken) {
      if (latest()) {
        pairedPluginAttempts.delete(attemptKey);
        set((state) =>
          withoutPairedModeFailure(state, target, CHAT_PLUGINS_FAILED_TITLE),
        );
      }
      return;
    }
    await publishPairedModelFailure(
      set,
      fence,
      target,
      reason,
      CHAT_PLUGINS_FAILED_TITLE,
      latest,
    );
    if (latest()) pairedPluginAttempts.delete(attemptKey);
    throw new Error(CHAT_PLUGINS_FAILED_TITLE);
  },

  setModelSelectionMode: async (mode, target): Promise<void> => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { activeTab } = context;
    if (!activeTab || activeTab.kind === 'file') return;
    if ((activeTab.modelSelectionMode === 'auto') === (mode === 'auto')) return;
    const pairedFence = mintFenceTokenFor(context.selection.projectId);
    if (pairedFence !== undefined && mode === 'manual') return;

    if (pairedFence !== undefined) {
      const target = { ...context.selection, chatId: context.chatId };
      const pendingKey = `${context.key}/${context.chatId}`;
      const pending = { requestId: nextMsgId() };
      set((state) => ({
        pendingModelSelectionModes: {
          ...state.pendingModelSelectionModes,
          [pendingKey]: pending,
        },
      }));
      let reason: string | undefined;
      let taken = false;
      let unconfirmed = false;
      try {
        const result = await setPairedComputerChatModelSelectionMode(
          pairedFence,
          { ...target, mode },
        );
        taken =
          result.outcome === 'applied' || result.outcome === 'already_applied';
        if (typeof result.reason === 'string') reason = result.reason;
      } catch (error) {
        unconfirmed = isPairedCallTimeout(error);
        reportClientAppError(error, { source: 'chat_model.paired_auto' });
      } finally {
        set((state) => {
          if (state.pendingModelSelectionModes[pendingKey] !== pending)
            return {};
          const pendingModelSelectionModes = {
            ...state.pendingModelSelectionModes,
          };
          delete pendingModelSelectionModes[pendingKey];
          return { pendingModelSelectionModes };
        });
      }
      if (unconfirmed) void showUnconfirmedPairedChange(pairedFence, target);
      else if (!taken)
        await publishPairedModelFailure(set, pairedFence, target, reason);
      return;
    }

    set((state) =>
      updateCapturedChatTab(state, context, (tab) => {
        const next = { ...tab };
        if (mode === 'auto') next.modelSelectionMode = 'auto';
        else delete next.modelSelectionMode;
        return next;
      }),
    );
    if (
      isScopeRevisionedLive(
        get(),
        context.selection.projectId,
        context.selection.worktreeId,
      )
    ) {
      await get().dispatchChatCommand(
        context.selection,
        {
          type: 'chat.patch_tab_settings',
          tabId: context.chatId,
          patch: { modelSelectionMode: mode === 'auto' ? 'auto' : null },
        },
        { failureNotice: MODEL_FAILURE_NOTICE },
      );
    }
  },

  setSpeed: async (speed, target): Promise<void> => {
    if (!isCodexSpeed(speed)) return;
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const capturedTarget = { ...context.selection, chatId: context.chatId };
    const eagerCreation = pendingEagerChatCreation(capturedTarget);
    if (eagerCreation) {
      if (await eagerCreation) await get().setSpeed(speed, capturedTarget);
      return;
    }
    const { selection: sel, chatId, activeTab } = context;
    if (!activeTab || activeTab.kind === 'file') return;
    const pairedFence = mintFenceTokenFor(sel.projectId);
    if (pairedFence !== undefined) {
      await sendPairedChatMode(set, pairedFence, { ...sel, chatId }, { speed });
      return;
    }
    if (isWebCoreScope(sel.projectId)) {
      if (!webCoreModelRunsFastMode(sel.projectId, activeTab.model)) return;
      await chatBackendFor(sel).chat.toggleCodexFastMode({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        enabled: codexSpeedFastMode(speed),
        speed,
      });
      return;
    }
    const provider = resolveDiscoveryProviderType(activeTab);
    if (!provider || !modelConfigForProviderSupportsFastMode(provider)) return;
    const enabled = codexSpeedFastMode(speed);
    const showSpeed = (next: CodexSpeed): void =>
      set((state) =>
        updateCapturedChatTab(state, context, (tab) => ({
          ...tab,
          modelConfig: { ...tab.modelConfig, ...codexSpeedFields(next) },
          fastModeExplicit: true,
          codexFastModeEnabled: codexSpeedFastMode(next),
        })),
      );
    const release = beginLocalCodexSpeedWrite(
      sel.projectId,
      sel.worktreeId,
      chatId,
      tabRequestedCodexSpeed(activeTab),
    );

    showSpeed(speed);

    try {
      await chatBackendFor(sel).chat.toggleCodexFastMode({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        enabled,
        speed,
      });
    } catch (error: unknown) {
      const rollback = release(true);
      if (rollback !== undefined) showSpeed(rollback);
      throw error;
    }
    const rollback = release(false);
    if (rollback !== undefined) showSpeed(rollback);
  },

  setContextWindow: async (contextWindow, target): Promise<void> => {
    const context = getWorktreeChatContext(get(), target);
    if (!context?.activeTab || context.activeTab.kind === 'file') return;
    const previous = context.activeTab.modelConfig?.contextWindow;
    const show = (next: typeof previous): void =>
      set((state) =>
        updateCapturedChatTab(state, context, (tab) => {
          const modelConfig = { ...tab.modelConfig };
          if (next === undefined) delete modelConfig.contextWindow;
          else modelConfig.contextWindow = next;
          return { ...tab, modelConfig };
        }),
      );
    show(contextWindow);
    await get().dispatchChatCommand(
      context.selection,
      {
        type: 'chat.patch_tab_settings',
        tabId: context.chatId,
        patch: { modelConfig: { contextWindow } },
      },
      { rollback: () => show(previous), failureNotice: MODEL_FAILURE_NOTICE },
    );
  },

  setFastMode: async (enabled, target): Promise<void> => {
    await get().setSpeed(codexSpeedFromFastMode(enabled), target);
  },

  toggleFastMode: (target): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context?.activeTab || context.activeTab.kind === 'file') return;
    if (isWebCoreScope(context.selection.projectId)) {
      const on =
        useWebCoreFastModeStore.getState().byChat[context.chatId] === true;
      void get().setFastMode(!on, target);
      return;
    }
    const provider = resolveDiscoveryProviderType(context.activeTab);
    if (!provider || !modelConfigForProviderSupportsFastMode(provider)) return;
    const fastMode = codexSpeedFastMode(
      tabRequestedCodexSpeed(context.activeTab),
    );
    void get().setFastMode(!fastMode, target);
  },

  setCodexFastMode: (enabled, target): void => {
    void get().setFastMode(enabled, target);
  },

  toggleCodexFastMode: (target): void => {
    get().toggleFastMode(target);
  },

  cycleThinkingLevel: (target): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const capturedTarget = { ...context.selection, chatId: context.chatId };
    const eagerCreation = pendingEagerChatCreation(capturedTarget);
    if (eagerCreation) {
      void eagerCreation.then((ready) => {
        if (ready) get().cycleThinkingLevel(capturedTarget);
      });
      return;
    }
    const { selection: sel, chatId, activeTab: tab } = context;
    if (!tab) return;
    if (tab.kind === 'file') return;
    if (isPairedComputerId(sel.projectId)) return;

    const providerType =
      tab.executionHarness ??
      (tab.model ? getExecutionHarnessForModel(tab.model) : undefined) ??
      resolveDiscoveryProviderType(tab) ??
      'claude';
    const webCore = isWebCoreScope(sel.projectId);
    const cycle = webCore
      ? webCoreThinkingLevels(
          useWebCoreModelCatalogStore.getState(),
          sel.projectId,
          tab.model,
        )
      : getEffectiveSupportedThinkingLevelsForModel(
          tab.model,
          isTabAiCreditsRouted(tab),
          providerType,
          tab.executionHarness,
        );
    if (webCore && cycle.length === 0) return;
    const next = advanceThinkingControlLevel(
      clampModelThinkingLevel(tab.thinkingLevel, cycle),
      cycle,
      cycle.includes('low'),
    );

    const finish = tab.queuedHookPlaceholder
      ? beginQueuedHookEdit(get, `${context.key}/${chatId}`, 'thinkingLevel')
      : undefined;
    set((state) =>
      updateCapturedChatTab(state, context, (t) => ({
        ...t,
        thinkingLevel: next,
        thinkingLevelExplicit: true,
        modelConfig: { ...t.modelConfig, thinkingLevel: next },
      })),
    );

    void chatBackendFor(sel)
      .chat.toggleThinkingLevel({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        level: next,
      })
      .finally(finish)
      .catch(reportUnlessUnavailable);
    void restartClaudeTerminalForSettingsChange(sel, chatId).catch(
      () => undefined,
    );
  },

  setThinkingLevel: async (level, target): Promise<void> => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const capturedTarget = { ...context.selection, chatId: context.chatId };
    const eagerCreation = pendingEagerChatCreation(capturedTarget);
    if (eagerCreation) {
      if (await eagerCreation)
        await get().setThinkingLevel(level, capturedTarget);
      return;
    }
    const { selection: sel, chatId, activeTab: tab } = context;
    if (!tab) return;
    if (tab.kind === 'file') return;
    const pairedFence = mintFenceTokenFor(sel.projectId);
    if (pairedFence !== undefined) {
      await sendPairedChatMode(
        set,
        pairedFence,
        { ...sel, chatId },
        { thinkingLevel: level },
      );
      return;
    }

    const providerType =
      tab.executionHarness ??
      (tab.model ? getExecutionHarnessForModel(tab.model) : undefined) ??
      resolveDiscoveryProviderType(tab) ??
      'claude';
    const next = normalizeThinkingForProvider(level, providerType);
    const modelConfig = { ...tab.modelConfig, thinkingLevel: next };
    const finish = tab.queuedHookPlaceholder
      ? beginQueuedHookEdit(get, `${context.key}/${chatId}`, 'thinkingLevel')
      : undefined;

    set((state) =>
      updateCapturedChatTab(state, context, (t) => ({
        ...t,
        thinkingLevel: next,
        thinkingLevelExplicit: true,
        modelConfig,
      })),
    );

    try {
      await chatBackendFor(sel).chat.toggleThinkingLevel({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        level: next,
      });
    } catch (error) {
      if (next !== 'persistent') {
        ignoreUnavailable(error);
      } else {
        reportClientAppError(error, { source: 'chat_mode.persistent_change' });
        set((state) => {
          const shown = state.worktreeChats[context.key]?.tabs.find(
            (candidate) => candidate.id === chatId,
          );
          if (
            shown?.modelConfig !== modelConfig &&
            !(
              finish &&
              shown?.queuedHookPlaceholder &&
              shown.model === tab.model &&
              shown.thinkingLevel === next &&
              pendingQueuedHookEdits(get, `${context.key}/${chatId}`)
                ?.thinkingLevel === finish
            )
          )
            return {};
          return {
            ...updateCapturedChatTab(state, context, (current) => ({
              ...current,
              thinkingLevel: tab.thinkingLevel,
              thinkingLevelExplicit: tab.thinkingLevelExplicit,
              modelConfig: finish
                ? { ...current.modelConfig, thinkingLevel: tab.thinkingLevel }
                : tab.modelConfig,
            })),
            ...chatModelFailure(
              state,
              capturedTarget,
              "Couldn't turn on Persistent. Check your model and account, then try again.",
              CHAT_STATE_COMMAND_FAILED_TITLE,
            ),
          };
        });
        return;
      }
    } finally {
      finish?.();
    }
    void restartClaudeTerminalForSettingsChange(sel, chatId).catch(
      () => undefined,
    );
  },
});
