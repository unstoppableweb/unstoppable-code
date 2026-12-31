import { beginQueuedHookEdit } from '../queued-hook-edits';
import { sameJsonValue } from '@canopy/app-state';
import {
  chatSurfaceUsesGlobalPluginDefaults,
  hasAnyTombstones,
  subtractPluginSelections,
  unionPluginSelections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  enqueueWorktreeTabDiscoveryRefresh,
  requestDiscoveryForChatTab,
  requestTabDiscovery,
  resolveDiscoveryProviderType,
  scheduleEmptyTabPluginSelectionSanitization,
} from '../discovery';
import {
  billingSeedFields,
  chatTabHasConversationContent,
  getDefaultPlugins,
  usesStampedChatDefault,
} from '../tab-utils';
import { saveChatPluginSelections } from '@/lib/chatPluginSelectionSave';
import { queueDesktopTryItSelectionUpdate } from '@/lib/tryItContinuationRunner';
import { withRequiredPluginSelectionsForTarget } from '../surface';
import { sanitizePluginSelectionsWithCachedSupport } from '../plugin-provider-support';
import {
  canDiscoverAntigravityDefault,
  resolveLaneForTarget,
  resolveBillingSeed,
  resolvePersistedDefaultChatInterfaceMode,
  configuredBotStartSelection,
  resolveTabDefaults,
} from '../defaults';
import { getPersistedClaudeChatInterfaceMode } from '@/lib/claude-tui-chats';
import {
  DEFAULT_APP_ADVISOR_MODEL,
  type ChatTabPluginSelections,
  clampThinkingLevelForModel,
  getProviderForModel,
  modelConfigForProviderSupportsFastMode,
  normalizeThinkingForProvider,
  resolveProviderModelConfig,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { codexSpeedFields, tabRequestedCodexSpeed } from '../codex-speed';
import { type ChatTab } from '../types';
import { withoutOwnPresentedFirstSend } from '../provisional-first-send';
import { getWorktreeChatContext, updateCapturedChatTab } from '../context';
import { isScopeRevisionedLive } from './revisioned';
import { isClaudeTerminalEligibleChatTab } from '@/lib/chat-provider';
import type { StateCreator } from 'zustand';
import type { ChatState, ChatDiscoverySlice } from '../state';
import { isCapabilityUnavailable, reportUnlessUnavailable } from '../backend';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';

export const createDiscoverySlice: StateCreator<
  ChatState,
  [],
  [],
  ChatDiscoverySlice
> = (set, get) => ({
  worktreeDefaultPlugins: {},

  tabDiscoveryLoading: new Set<string>(),

  setWorktreeDefaultPlugins: (projectId, worktreeId, selections): void => {
    const key = `${projectId}/${worktreeId}`;
    set((state) => {
      const nextDefaults = { ...state.worktreeDefaultPlugins };
      if (selections) {
        nextDefaults[key] = selections;
      } else {
        delete nextDefaults[key];
      }
      return { worktreeDefaultPlugins: nextDefaults };
    });
  },

  handleTabDiscoveryEvent: (event): void => {
    const { chatId } = event;
    if (!chatId) return;

    if (event.discovery === null) {
      const next = new Set(get().tabDiscoveryLoading);
      next.add(chatId);
      set({ tabDiscoveryLoading: next });
      return;
    }

    const { discovery } = event;
    const nextLoading = new Set(get().tabDiscoveryLoading);
    nextLoading.delete(chatId);

    const wtKey = `${event.projectId}/${event.worktreeId}`;

    set((state) => {
      const wc = state.worktreeChats[wtKey];
      if (!wc) {
        return { tabDiscoveryLoading: nextLoading };
      }

      const updatedTabs = wc.tabs.map((t) =>
        t.id === chatId && !sameJsonValue(t.discovery, discovery)
          ? { ...t, discovery }
          : t,
      );
      if (updatedTabs.every((tab, index) => tab === wc.tabs[index])) {
        return { tabDiscoveryLoading: nextLoading };
      }
      const updated = { ...wc, tabs: updatedTabs };
      return {
        worktreeChats: { ...state.worktreeChats, [wtKey]: updated },
        tabDiscoveryLoading: nextLoading,
      };
    });
  },

  retriggerTabDiscovery: (
    projectId,
    worktreeId,
    chatId,
    pluginSelections,
    providerType,
    selectedRepoId,
  ): void => {
    requestTabDiscovery({
      projectId,
      worktreeId,
      chatId,
      pluginSelections,
      providerType,
      selectedRepoId,
    });
  },

  refreshWorktreeTabDiscoveries: (projectId, worktreeId): void => {
    const key = `${projectId}/${worktreeId}`;
    const wc = get().worktreeChats[key];
    if (!wc) {
      return;
    }

    const defaultPluginSelections = getDefaultPlugins(
      projectId,
      worktreeId,
      get().worktreeDefaultPlugins,
    );

    for (const tab of wc.tabs) {
      requestDiscoveryForChatTab({
        projectId,
        worktreeId,
        tab,
        defaultPluginSelections,
      });
    }
  },

  queueWorktreeTabDiscoveryRefresh: (projectId, worktreeId): void => {
    enqueueWorktreeTabDiscoveryRefresh(projectId, worktreeId);
  },

  syncEmptyChatPluginSelections: async (
    projectId,
    worktreeId,
    selections,
    options,
  ): Promise<void> => {
    const key = `${projectId}/${worktreeId}`;
    const wc = get().worktreeChats[key];
    if (!wc) return;

    if (chatSurfaceUsesGlobalPluginDefaults(projectId)) {
      get().queueWorktreeTabDiscoveryRefresh(projectId, worktreeId);
      return;
    }

    const activeTab = wc.tabs.find((tab) => tab.id === wc.activeTabId);
    if (!activeTab || activeTab.messages.length > 0) return;
    if (activeTab.kind === 'file') return;
    if (
      options?.repoId !== undefined &&
      activeTab.selectedRepoId !== options.repoId
    ) {
      return;
    }

    const providerType = resolveDiscoveryProviderType(activeTab);
    const chosenSelections = withRequiredPluginSelectionsForTarget(
      projectId,
      worktreeId,
      sanitizePluginSelectionsWithCachedSupport(
        structuredClone(selections),
        providerType,
      ),
    );
    if (!chosenSelections) return;
    let nextSelections: ChatTabPluginSelections;
    try {
      ({ pluginSelections: nextSelections } = await saveChatPluginSelections({
        projectId,
        worktreeId,
        chatId: activeTab.id,
        pluginSelections: chosenSelections,
      }));
    } catch (error: unknown) {
      if (isCapabilityUnavailable(error)) return;
      throw error;
    }
    set((state) => {
      const currentWc = state.worktreeChats[key];
      if (!currentWc) return state;

      const currentActiveTab = currentWc.tabs.find(
        (tab) => tab.id === currentWc.activeTabId,
      );
      if (
        !currentActiveTab ||
        currentActiveTab.messages.length > 0 ||
        currentActiveTab.kind === 'file'
      ) {
        return state;
      }
      if (
        options?.repoId !== undefined &&
        currentActiveTab.selectedRepoId !== options.repoId
      ) {
        return state;
      }

      const updatedTabs = currentWc.tabs.map((tab) =>
        tab.id === currentWc.activeTabId
          ? { ...tab, pluginSelections: nextSelections }
          : tab,
      );
      const updated = { ...currentWc, tabs: updatedTabs };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });

    requestTabDiscovery({
      projectId,
      worktreeId,
      chatId: activeTab.id,
      pluginSelections: nextSelections,
      providerType,
      selectedRepoId: activeTab.selectedRepoId,
    });
    scheduleEmptyTabPluginSelectionSanitization({
      projectId,
      worktreeId,
      chatId: activeTab.id,
      providerType,
    });
  },

  syncActiveEmptyTabToDefaults: async (target, options): Promise<void> => {
    const modelDefaults = await get().ensureModelDefaultsLoaded();
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { selection: sel, key } = context;
    const activeTab =
      context.activeTab &&
      withoutOwnPresentedFirstSend(
        context.activeTab,
        options?.presentedUserMessageId,
      );
    if (isWebCoreScope(sel.projectId) || isPairedComputerId(sel.projectId))
      return;

    if (!activeTab || activeTab.messages.length > 0) return;

    if (activeTab.kind === 'file') return;

    if (
      activeTab.queuedMessages.length > 0 ||
      activeTab.status !== 'idle' ||
      chatTabHasConversationContent(activeTab)
    ) {
      return;
    }

    const modelIsOurs = usesStampedChatDefault(activeTab);

    const resolvedTabDefaults: ReturnType<typeof resolveTabDefaults> =
      modelIsOurs ? resolveTabDefaults(sel.projectId, modelDefaults) : {};
    const defaultModel = resolvedTabDefaults.model;

    const antigravityTransition =
      modelIsOurs &&
      defaultModel !== undefined &&
      defaultModel !== activeTab.model &&
      (getProviderForModel(defaultModel) === 'antigravity' ||
        activeTab.providerType === 'antigravity');
    const advisorLane = isBotProjectId(sel.projectId)
      ? resolveLaneForTarget(sel.projectId, modelDefaults)
      : undefined;
    const draftPinsTab =
      activeTab.model !== undefined &&
      get().composerTextPresent[activeTab.id] === true &&
      !antigravityTransition &&
      !(
        modelIsOurs &&
        configuredBotStartSelection(modelDefaults).model ===
          DEFAULT_APP_ADVISOR_MODEL &&
        advisorLane?.outcome === 'resolved' &&
        !advisorLane.provisional &&
        defaultModel !== undefined &&
        defaultModel !== activeTab.model
      );
    if (draftPinsTab) return;

    const defaultThinking = resolvedTabDefaults.thinkingLevel;
    const defaultModelConfigRaw = resolvedTabDefaults.modelConfig;
    const nextModel = defaultModel ?? activeTab.model;
    const nextProviderType =
      modelIsOurs && nextModel
        ? getProviderForModel(nextModel)
        : activeTab.providerType;
    if (modelIsOurs && nextModel && !nextProviderType) return;
    const restampsAntigravity =
      antigravityTransition || nextProviderType === 'antigravity';
    const levelFollowsRestamp =
      restampsAntigravity || isBotProjectId(sel.projectId);
    const restampedThinking =
      levelFollowsRestamp && activeTab.thinkingLevelExplicit && nextModel
        ? clampThinkingLevelForModel(activeTab.thinkingLevel, nextModel)
        : undefined;
    const nextThinking = modelIsOurs
      ? nextProviderType
        ? normalizeThinkingForProvider(
            restampedThinking ?? defaultThinking ?? activeTab.thinkingLevel,
            nextProviderType,
          )
        : (defaultThinking ?? activeTab.thinkingLevel)
      : activeTab.thinkingLevel;
    const defaultInterfaceMode = canDiscoverAntigravityDefault(
      sel.projectId,
      modelDefaults,
    )
      ? activeTab.interfaceMode
      : resolvePersistedDefaultChatInterfaceMode(sel.projectId, modelDefaults);
    const nextInterfaceMode =
      isClaudeTerminalEligibleChatTab({
        model: nextModel,
        providerType: nextProviderType,
      }) && defaultInterfaceMode !== undefined
        ? defaultInterfaceMode
        : undefined;

    const nextBillingFields = modelIsOurs
      ? billingSeedFields(resolveBillingSeed(modelDefaults, sel.projectId))
      : undefined;
    const billingUnchanged =
      nextBillingFields === undefined ||
      ((activeTab.aiCreditsRouting?.active === true) ===
        'aiCreditsRouting' in nextBillingFields &&
        (activeTab.subscriptionBillingOverride === true) ===
          'subscriptionBillingOverride' in nextBillingFields);

    const resolvedNextModelConfig =
      modelIsOurs && nextModel
        ? resolveProviderModelConfig(
            nextProviderType ?? 'claude',
            {
              ...(nextThinking ? { thinkingLevel: nextThinking } : {}),
              ...(defaultModelConfigRaw
                ? { modelConfig: defaultModelConfigRaw }
                : {}),
            },
            undefined,
          )
        : undefined;
    const nextModelConfig = resolvedNextModelConfig
      ? {
          ...resolvedNextModelConfig,
          ...(activeTab.fastModeExplicit &&
          modelConfigForProviderSupportsFastMode(nextProviderType ?? 'claude')
            ? codexSpeedFields(tabRequestedCodexSpeed(activeTab))
            : {}),
          ...(levelFollowsRestamp
            ? { thinkingLevel: nextThinking }
            : activeTab.modelConfig?.thinkingLevel && nextModel
              ? {
                  thinkingLevel: clampThinkingLevelForModel(
                    activeTab.modelConfig.thinkingLevel,
                    nextModel,
                  ),
                }
              : {}),
        }
      : resolvedNextModelConfig;
    const thinkingLevel = nextModelConfig?.thinkingLevel ?? nextThinking;
    const modelConfigUnchanged =
      nextModelConfig === undefined ||
      JSON.stringify(activeTab.modelConfig ?? null) ===
        JSON.stringify(nextModelConfig);

    if (
      activeTab.model === nextModel &&
      activeTab.providerType === nextProviderType &&
      activeTab.thinkingLevel === thinkingLevel &&
      billingUnchanged &&
      modelConfigUnchanged &&
      (activeTab.interfaceMode ?? 'canopy') === (nextInterfaceMode ?? 'canopy')
    ) {
      return;
    }

    set((state) => {
      const currentWc = state.worktreeChats[key];
      if (!currentWc) return state;
      const updatedTabs = currentWc.tabs.map((tab) => {
        if (tab.id !== activeTab.id) {
          return tab;
        }
        const nextTab: ChatTab = {
          ...tab,
          thinkingLevel,
          ...(modelIsOurs && nextModel
            ? {
                model: nextModel,
                defaultStampModel: nextModel,
                ...(nextModelConfig ? { modelConfig: nextModelConfig } : {}),
                ...(nextProviderType ? { providerType: nextProviderType } : {}),
              }
            : {}),
        };
        if (nextBillingFields) {
          delete nextTab.aiCreditsRouting;
          delete nextTab.subscriptionBillingOverride;
          Object.assign(nextTab, nextBillingFields);
        }
        const persistedInterfaceMode = isClaudeTerminalEligibleChatTab({
          model: nextModel,
          providerType: nextProviderType,
        })
          ? getPersistedClaudeChatInterfaceMode(nextInterfaceMode)
          : undefined;
        if (persistedInterfaceMode) {
          nextTab.interfaceMode = persistedInterfaceMode;
        } else {
          delete nextTab.interfaceMode;
        }
        return nextTab;
      });
      const updated = { ...currentWc, tabs: updatedTabs };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });

    requestTabDiscovery({
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      chatId: activeTab.id,
      pluginSelections: activeTab.pluginSelections,
      providerType: nextProviderType,
    });

    if (
      nextBillingFields &&
      !billingUnchanged &&
      isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)
    )
      await get().dispatchChatCommand(sel, {
        type: 'chat.patch_tab_settings',
        tabId: activeTab.id,
        patch: {
          aiCreditsRouting:
            'aiCreditsRouting' in nextBillingFields
              ? (nextBillingFields.aiCreditsRouting ?? null)
              : null,
          subscriptionBillingOverride:
            'subscriptionBillingOverride' in nextBillingFields,
        },
      });
  },

  setPluginSelections: (
    selections: ChatTabPluginSelections,
    target,
    deferredToolsAllowed,
    options,
  ): ChatTabPluginSelections | undefined => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return undefined;
    const { selection: sel, chatId, activeTab, worktreeChat: wc } = context;
    if (activeTab?.kind === 'file') return undefined;
    const effectiveSelections = withRequiredPluginSelectionsForTarget(
      sel.projectId,
      sel.worktreeId,
      selections,
    );
    if (!effectiveSelections) return undefined;
    const basedOnChatPlugins = {
      pluginSelections: activeTab?.pluginSelections,
      disabledGlobalPluginSelections: activeTab?.disabledGlobalPluginSelections,
      deferredToolsAllowed: activeTab?.deferredToolsAllowed,
    };

    const finish =
      activeTab?.queuedHookPlaceholder && !options?.runtimeAlreadyUpdated
        ? beginQueuedHookEdit(
            get,
            `${context.key}/${chatId}`,
            'pluginSelections',
            ...(typeof deferredToolsAllowed === 'boolean'
              ? (['deferredToolsAllowed'] as const)
              : []),
          )
        : undefined;
    set((state) =>
      updateCapturedChatTab(state, context, (t) => {
        const next = {
          ...t,
          pluginSelections: effectiveSelections,
          ...(typeof deferredToolsAllowed === 'boolean'
            ? { deferredToolsAllowed }
            : {}),
          ...(options?.sdkSessionId
            ? { sdkSessionId: options.sdkSessionId }
            : {}),
        };
        if (options?.disabledGlobalPluginSelections !== undefined) {
          if (hasAnyTombstones(options.disabledGlobalPluginSelections)) {
            next.disabledGlobalPluginSelections =
              options.disabledGlobalPluginSelections;
          } else {
            delete next.disabledGlobalPluginSelections;
          }
        }
        return next;
      }),
    );

    void (async (): Promise<void> => {
      if (
        !options?.runtimeAlreadyUpdated &&
        chatSurfaceUsesGlobalPluginDefaults(sel.projectId)
      ) {
        const before = activeTab?.pluginSelections ?? {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
          mcpServerRefs: [],
        };
        const removed = subtractPluginSelections(before, effectiveSelections);
        const added = subtractPluginSelections(effectiveSelections, before);
        const destination = { ...sel, chatId };
        await queueDesktopTryItSelectionUpdate(destination, async () => {
          const live = getWorktreeChatContext(get(), destination);
          if (
            !live?.activeTab ||
            live.activeTab.kind === 'file' ||
            live.activeTab.readOnly ||
            live.activeTab.pendingInitialCreation
          )
            return;
          const nextSelections = withRequiredPluginSelectionsForTarget(
            sel.projectId,
            sel.worktreeId,
            unionPluginSelections(
              subtractPluginSelections(
                live.activeTab.pluginSelections ?? {
                  collectionIds: [],
                  skillRefs: [],
                  pluginRefs: [],
                  mcpServerRefs: [],
                },
                removed,
              ),
              added,
            ),
          );
          if (!nextSelections) return;
          const response = await saveChatPluginSelections({
            projectId: sel.projectId,
            worktreeId: sel.worktreeId,
            chatId,
            pluginSelections: nextSelections,
            basedOnChatPlugins,
            ...(options?.disabledGlobalPluginSelections !== undefined
              ? {
                  disabledGlobalPluginSelections:
                    options.disabledGlobalPluginSelections,
                }
              : {}),
            ...(typeof deferredToolsAllowed === 'boolean'
              ? { deferredToolsAllowed }
              : {}),
          });
          get().setPluginSelections(
            response.pluginSelections,
            destination,
            response.deferredToolsAllowed,
            {
              ...options,
              runtimeAlreadyUpdated: true,
            },
          );
        });
        return;
      }

      if (!options?.runtimeAlreadyUpdated) {
        await queueDesktopTryItSelectionUpdate({ ...sel, chatId }, () =>
          saveChatPluginSelections({
            projectId: sel.projectId,
            worktreeId: sel.worktreeId,
            chatId,
            pluginSelections: effectiveSelections,
            basedOnChatPlugins,
            ...(options?.disabledGlobalPluginSelections !== undefined
              ? {
                  disabledGlobalPluginSelections:
                    options.disabledGlobalPluginSelections,
                }
              : {}),
            ...(typeof deferredToolsAllowed === 'boolean'
              ? { deferredToolsAllowed }
              : {}),
          }),
        );
      }

      requestTabDiscovery({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        pluginSelections: effectiveSelections,
        providerType: resolveDiscoveryProviderType(
          wc.tabs.find((t) => t.id === chatId),
        ),
      });
    })()
      .finally(finish)
      .catch(reportUnlessUnavailable);
    return effectiveSelections;
  },
});
