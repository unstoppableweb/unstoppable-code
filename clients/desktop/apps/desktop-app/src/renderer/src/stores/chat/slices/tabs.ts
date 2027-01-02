import type { OnBackgroundTurnNeedsPerson } from '@/lib/app-actions/request-presentation';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { activeTabCloseSuccessor } from '@canopy/agent-transcript/lib/tab-close-successor';
import { inlineFailureText } from '@/lib/inline-app-error';
import { prepareOpenCodeVisibleFork } from '@canopy/desktop-shared/lib/opencode-fork-context';
import { chatStoreApi } from '../store-ref';
import { announceFilePanelOpen } from '@/lib/panels/file-panel-open-intent';
import { newChatPluginDefaultsStamp } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { mergeAgentArtifactCarryRecords } from '../agent-artifact-carry';
import {
  canNavigateToWorktreeFromSidebarItems,
  isPairedChatScope,
} from '@/lib/worktreeNavigation';
import { canOpenPairedComputerTask } from '../../oneWindowStore';
import { useProjectsStore } from '../../projectsStore';
import {
  type ArchivedChatSummary,
  type ApprovalMode,
  type ApprovalRequestEvent,
  type ChatActiveSessions,
  type ChatAdhocMigratedCopy,
  type ChatCommand,
  type ChatCommandResult,
  type ChatModel,
  type ChatQueueUpdatedEvent,
  getExecutionHarnessForModel,
  getProviderForModel,
  isPipelineEditorTurnTarget,
  isTerminalBackedInterfaceMode,
  resolveProviderModelConfig,
  type RelayedActionReference,
  type WorktreeSelection,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { resolveClaudeForkResumePoint } from '@canopy/desktop-shared/lib/claude-fork-resume-point';
import {
  canContinueOnOtherHarness,
  type BotPrimaryHandoffScope,
} from '@/lib/chatProviderLock';
import { normalizeChatCustomTitle } from '@/lib/chatTabLabel';
import { getProviderLabel } from '@/lib/providerLabels';
import type { ForkedPanelTabBinding } from '@canopy/desktop-shared/panels/fork-layout';
import { withWorktreeRelocationInstruction } from '@canopy/desktop-shared/lib/pending-system-instructions';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { trackPairedRead } from '../paired-computer/account-generation';
import { isWebCoreScope } from '@/lib/chat-authority';
import { isCloudTaskDeleted } from '../web-core/task-deletions';
import { hasPrivateChatWork } from '../local-refusal';
import {
  flushPendingChatDraftWrites,
  shownChatDraftValue,
} from '@/lib/chatDraftStorage';
import { moveCombinedChatDrafts } from '@/lib/combinedChatDrafts';
import { removePromptStash } from '@/lib/promptStashStorage';
import { isCoworkChatTarget } from '@/lib/cowork';
import { useNavigationStore } from '../../navigationStore';
import { useStartupResumeStore } from '../../startupResumeStore';
import {
  cancelDelayedUnreadChatNotificationsForWorktree,
  getVisibleWorktreeKey,
  tabNeedsVisibleAcknowledgement,
  tabsStillNeedAttention,
} from '../notifications';
import {
  blockedPersistenceKeys,
  scheduleStreamingVerification,
} from '../persistence';
import {
  canUnloadIdleWorktreeChat,
  CHAT_HYDRATION_CONCURRENCY,
  clearWorktreeHydrationState,
  getIdleWorktreeChatCandidates,
  hydratedKeys,
  hydrationLastTouchedAt,
  type IdleWorktreeChatCandidate,
  loadingKeys,
  mergeHydratedWorktreeChatState,
  pruneUnreadWorktreeKey,
  recordWorktreeChatTouch,
  removeWorktreeRuntimeState,
  revisionedSetupPendingKeys,
  speculativeHydrationKeys,
  emptyBadgeReads,
  scheduleIdleChatUnload,
  shouldKeepWorktreeChatHydrated,
  waitForHydrationSetup,
  waitForWorktreeHydration,
  pendingEagerChatCreation,
} from '../hydration';
import {
  delay,
  mapWithConcurrency,
  splitWorktreeKey,
  worktreeKey,
} from '../utils';
import {
  antigravityDefaultScope,
  resolveBillingSeed,
  resolveDefaultChatInterfaceMode,
  resolveDeferredToolsAllowedDefault,
  resolveTabDefaults,
  resolveProviderDefaults,
} from '../defaults';
import {
  applyResolvedApprovalModeForNewTab,
  approvalDefaultCacheKey,
  pendingProvisionalApprovalMode,
  confirmFirstChatMode,
  isNarrowerApprovalMode,
  recordPendingFirstChatPick,
  refreshCreationMode,
} from '../approval-defaults';
import {
  beginFilePick,
  billingSeedFields,
  buildClosedTabsState,
  chatTabHasConversationContent,
  cloneChatTabTranscript,
  inheritedPluginDefaultsCarry,
  createBranchTabTitle,
  createContinuedTabTitle,
  createForkTabTitle,
  emptyWorktreeChat,
  getDefaultPlugins,
  getOnlyQueuedHookPlaceholderQueueId,
  isPristineChatTab,
  isTabAiCreditsRouted,
  recordAcceptedFilePick,
  resolveTabProviderType,
  resetPersistentForModelChange,
  selectMessagesForForkOrBranch,
  usesStampedChatDefault,
} from '../tab-utils';
import { createSeededTabUsage } from '@canopy/desktop-shared/lib/chat-usage-normalization';
import { continuationHandoffText } from '@canopy/desktop-shared/lib/chat-continuation';
import { sanitizePersistedChatMessages } from '@/lib/chatMessageSanitization';
import {
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  codexSpeedFields,
  retainedCodexSpeedFields,
  tabRequestedCodexSpeed,
} from '../codex-speed';
import {
  getFreshEnoughPluginProviderSupportIndex,
  getPluginProviderSupportLoadGeneration,
  invalidatePluginProviderSupportIndexLoad,
  pluginProviderSupportKey,
  loadPluginProviderSupportIndex,
  sanitizePluginSelectionsForProvider,
  sanitizePluginSelectionsWithCachedSupport,
} from '../plugin-provider-support';
import type { PluginProviderSupportIndex } from '../plugin-provider-support';
import { extractIpcErrorMessage } from '@/lib/errors';
import {
  fromPersistedTabs,
  relabelFileTabs,
  toPersistedTab,
} from '../persisted-tabs';
import {
  attachHostQueueSummariesFromQueueSnapshots,
  attachHostQueueMirror,
  hostQueueViewsToQueuedMessages,
} from '../queue-mirror';
import {
  derivePendingQuestionUnreadState,
  hasPendingQuestionForChat,
  hydratePendingQuestionsFromFile,
  removePendingQuestionsForChats,
} from '../pending-questions';
import {
  hydratePendingApprovalsFromFile,
  closeTimersForRemovedApprovals,
  reconcileLivePendingApprovals,
  removePendingApprovalsForChats,
} from '../pending-approvals';
import { pendingApprovalModeTransitions } from './approvals';
import {
  NO_ATTENTION_LANDING,
  resolveAttentionLanding,
  type AttentionLanding,
} from '../attention-landing';
import {
  beginWorktreeEntry,
  cancelWorktreeEntry,
  forgetClosedLayoutChoice,
  getWorktreeEntry,
  isCurrentWorktreeEntry,
  hasPendingAttentionLanding,
  recordExplicitEntryTab,
  settleWorktreeEntry,
  preservesLandedAttention,
  type WorktreeEntryIntent,
} from '../attention-landing-intent';
import { restoreStreamingTabs } from '../session-restore';
import {
  chatTabHasArchivableHistory,
  getChatTabCloseBlocker,
  notifyCloseBlocked,
  type ChatCloseBlocker,
} from '../close-guard';
import { useActivityStore } from '../../activityStore';
import { useOllamaConnectionBannerStore } from '../../ollamaConnectionBannerStore';
import { markWorktreeDiffStatsActivity } from '../../projectsStore.diffStatsRuntime';
import {
  requestTabDiscovery,
  resolveDiscoveryProviderType,
  scheduleEmptyTabPluginSelectionSanitization,
  shouldRequestVisibleTabDiscovery,
} from '../discovery';
import {
  appendNewTab,
  applyFallbackWorktreeChatState,
  closeOwedNewChat,
  keepStarterWithText,
  restoreUnsavedChats,
} from '../tab-lifecycle';
import { hasUnsavedChatCopy } from '@/lib/unsavedChats';
import { newChatClosesSettled } from '../closing-new-chats';
import { deferStarterChat } from '../starter-chat-holds';
import {
  inFlightTabCreation,
  pendingTabCreation,
  pendingTabCreationDetails,
  registerPendingTabCreation,
} from '../pending-tab-creation';
import {
  beginPendingWorktreeTabFork,
  isWorktreeTabForkPending,
} from '../pending-worktree-tab-forks';
import {
  isPipelineEditorChatTarget,
  isSentinelWriteAllowed,
  shouldArchiveChatTargetOnClose,
  withRequiredPipelineEditorSkill,
  withRequiredPluginSelectionsForTarget,
} from '../surface';
import {
  hasPendingTrackedPlanReview,
  triggerPlanDetectionScan,
} from '../plan-utils';
import {
  type ChatActionTarget,
  type ChatMessage,
  type ChatTab,
  type HydratedWorktreeTabsResult,
  type WorktreeChatState,
} from '../types';
import {
  clearChatScrollPosition,
  clearEditorScrollPosition,
  clearFileViewerScrollPosition,
} from '@/lib/tab-scroll-positions';
import {
  closeOpenTurnTimers,
  settleForkSnapshotMessages,
} from '../event-transforms';
import { nextMsgId, nextTabId } from '../ids';
import { placeContinuedTab } from '../continued-tab-placement';
import {
  buildBranchChatNamingText,
  buildHandoffSummaryInput,
} from '../messages';
import {
  HANDOFF_SUMMARY_TIMEOUT_MS,
  PLUGIN_SUPPORT_INDEX_TIMEOUT_MS,
} from '../constants';
import { prepareBranchFromWorktree } from '@/lib/prepareBranchFromWorktree';
import { desktopFileSessionController } from '@/lib/file-viewer/desktop-file-session-controller';
import {
  nextFileViewModeSequence,
  rememberClosedFileViewMode,
  rememberFileViewModeChoice,
  rememberFileViewModeBeforeDiff,
  resolveNewFileTabViewMode,
} from '@/lib/file-viewer/last-view-mode';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import { useFileTabUiStore } from '../../fileTabUiStore';
import { useClaudeTerminalStore } from '@/stores/claudeTerminalStore';
import { useIngestionLagStore } from '@/stores/ingestionLagStore';
import {
  isLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
import { useFileListStore } from '../../fileListStore';
import type { StateCreator } from 'zustand';
import type {
  ChatCommandDispatchOptions,
  BranchTabResult,
  ChatState,
  ChatTabDropTarget,
  ChatTabsSlice,
  ContinueTabOnProviderResult,
  HandoffSummaryRunOptions,
} from '../state';
import {
  beginOptimisticActiveTabSelection,
  beginOptimisticTabClose,
  confirmOptimisticActiveTabSelection,
  confirmOptimisticTabClose,
  isCanonicalActiveTab,
  isChatScopeCommandBlocked,
  isScopeRevisionedLive,
  revisionedChatStateSupported,
  rollbackOptimisticActiveTabSelection,
  rollbackOptimisticTabClose,
  settleOptimisticTabClose,
  refreshChatScopeRevisioned,
  waitForChatScopeLive,
  workflowRestoreRevisionDuringClose,
} from './revisioned';
import type { ChatCommandDisposition } from '../revisioned-commands';
import {
  chatApprovalAuthorityKey,
  chatBackendFor,
  ignoreUnavailable,
  isCapabilityUnavailable,
  localChatBackend,
  type ChatBackendScope,
} from '../backend';
import { withCommandFailedNotice } from '../chat-state-notices';
import { chatScopeKey } from '../revisioned-sync';
import { activeChatSelection } from '../active-chat-selection';
import {
  chatCloseRecovery,
  CHAT_CLOSE_FAILED_TITLE,
  CHAT_FILE_TAB_FAILED_TITLE,
  CHAT_FORK_FAILED_TITLE,
  CHAT_RENAME_FAILED_TITLE,
  CHAT_STATE_COMMAND_FAILED_NOTICE,
  CHAT_TAB_ORDER_FAILED_TITLE,
} from '../revisioned-copy';

const CLOSE_FAILURE_NOTICE = {
  title: CHAT_CLOSE_FAILED_TITLE,
  scope: 'worktree',
} as const;
const FILE_TAB_FAILURE_NOTICE = {
  title: CHAT_FILE_TAB_FAILED_TITLE,
  scope: 'worktree',
} as const;
const TAB_ORDER_FAILURE_NOTICE = {
  title: CHAT_TAB_ORDER_FAILED_TITLE,
  scope: 'worktree',
} as const;

function chatArchiveRefusedNotice(
  state: Pick<ChatState, 'chatStateNotices'>,
  projectId: string,
  worktreeId: string,
  error: unknown,
): Pick<ChatState, 'chatStateNotices'> {
  return {
    chatStateNotices: {
      ...state.chatStateNotices,
      [chatScopeKey(projectId, worktreeId)]: {
        kind: 'command_failed',
        title: CHAT_CLOSE_FAILED_TITLE,
        message: chatCloseRecovery(error) ?? CHAT_STATE_COMMAND_FAILED_NOTICE,
      },
    },
  };
}

async function runRevisionedPostHydration(
  get: () => ChatState,
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const key = worktreeKey({ projectId, worktreeId });
  let installed = get().worktreeChats[key];
  if (!installed) return;

  if (
    installed.tabs.length === 0 ||
    installed.tabs.some((tab) => tab.pendingInitialCreation)
  ) {
    await get().ensureWorktreeHasChatTab({ projectId, worktreeId });
    installed = get().worktreeChats[key];
    if (!installed) return;
  }

  useActivityStore
    .getState()
    .reconstructFromMessages(projectId, worktreeId, installed.tabs);

  const activeTab = installed.tabs.find(
    (tab) => tab.id === installed.activeTabId,
  );
  if (!activeTab) return;
  triggerPlanDetectionScan(activeTab, projectId, worktreeId);
  if (
    shouldRequestVisibleTabDiscovery({
      chatId: activeTab.id,
      tab: activeTab,
      tabDiscoveryLoading: get().tabDiscoveryLoading,
    })
  ) {
    requestTabDiscovery({
      projectId,
      worktreeId,
      chatId: activeTab.id,
      pluginSelections:
        activeTab.pluginSelections ??
        getDefaultPlugins(projectId, worktreeId, get().worktreeDefaultPlugins),
      providerType: resolveDiscoveryProviderType(activeTab),
    });
  }
}

function createResolvedReplacementTab(
  state: ChatState,
  projectId: string,
  worktreeId: string,
  tabId: string,
): ChatTab {
  const {
    model: defaultModel,
    thinkingLevel: defaultThinking,
    modelConfig: defaultModelConfig,
  } = resolveTabDefaults(projectId, state.modelDefaults);
  const replacement = emptyWorktreeChat({
    pluginSelections: withRequiredPluginSelectionsForTarget(
      projectId,
      worktreeId,
      getDefaultPlugins(projectId, worktreeId, state.worktreeDefaultPlugins),
    ),
    model: defaultModel,
    thinkingLevel: defaultThinking,
    defaultChatInterfaceMode: resolveDefaultChatInterfaceMode(
      projectId,
      state.modelDefaults,
    ),
    modelConfig: defaultModelConfig,
    deferredToolsAllowed: resolveDeferredToolsAllowedDefault(
      projectId,
      worktreeId,
      state.deferredToolsDefaults,
    ),
    billingSeed: resolveBillingSeed(state.modelDefaults, projectId),
    ...newChatPluginDefaultsStamp(projectId),
  }).tabs[0];
  if (!replacement) {
    throw new Error('Expected a resolved replacement chat tab');
  }
  return { ...replacement, id: tabId };
}

async function createPersistedReplacementTab(
  state: ChatState,
  projectId: string,
  worktreeId: string,
  tabId: string,
): Promise<ChatTab> {
  const approvalMode: ApprovalMode = await state.fetchApprovalDefault(
    projectId,
    worktreeId,
    { forceFresh: true },
  );
  return {
    ...createResolvedReplacementTab(state, projectId, worktreeId, tabId),
    approvalMode,
  };
}

function unsentWork(state: ChatState, tab: ChatTab): string {
  return JSON.stringify([
    shownChatDraftValue(tab.id, state.tabDrafts[tab.id]),
    tab.pendingAttachments?.map((file) => file.absolutePath) ?? [],
    state.pendingEditorSelections[tab.id]?.map(({ id }) => id) ?? [],
  ]);
}

function pinnedFirst(tabs: readonly ChatTab[]): ChatTab[] {
  return [
    ...tabs.filter((tab) => tab.pinned === true),
    ...tabs.filter((tab) => tab.pinned !== true),
  ];
}

function workflowTabRestoredAfterClose(
  state: ChatState,
  target: ChatActionTarget,
  tabId: string,
  closeToken: number,
  closeRevision: number | undefined,
): boolean {
  if (
    closeRevision === undefined ||
    !isPipelineEditorTurnTarget(target.projectId, target.worktreeId)
  ) {
    return false;
  }
  const restoredRevision = workflowRestoreRevisionDuringClose(
    closeToken,
    tabId,
  );
  if (restoredRevision != null && restoredRevision > closeRevision) return true;
  const key = worktreeKey(target);
  const projectedRevision = state.chatStateSync[key]?.revision;
  return (
    projectedRevision != null &&
    projectedRevision > closeRevision &&
    state.worktreeChats[key]?.tabs.some((tab) => tab.id === tabId) === true
  );
}

async function waitForWorkflowReorderCreations(
  get: () => ChatState,
  target: ChatActionTarget,
): Promise<boolean> {
  const { projectId, worktreeId } = target;
  const key = worktreeKey(target);
  while (await waitForChatScopeLive(projectId, worktreeId)) {
    const tabs = get().worktreeChats[key]?.tabs ?? [];
    const eagerCreations = tabs.flatMap(({ id, pendingInitialCreation }) => {
      if (!pendingInitialCreation) return [];
      const creation = pendingEagerChatCreation({
        projectId,
        worktreeId,
        chatId: id,
      });
      return creation ? [creation] : [];
    });
    if (eagerCreations.length > 0) {
      if ((await Promise.all(eagerCreations)).includes(false)) return false;
      continue;
    }
    const creations = tabs.flatMap(({ id }) => {
      const creation = pendingTabCreationDetails(projectId, worktreeId, id);
      return creation ? [creation] : [];
    });
    if (creations.length === 0) return true;
    const outcomes = await Promise.all(creations.map(({ promise }) => promise));
    if (outcomes.some((outcome) => outcome !== 'accepted')) return false;
    const projectedRevision = get().chatStateSync[key]?.revision;
    if (
      projectedRevision != null &&
      creations.some((creation) => {
        const revision = creation.getRevision();
        return revision !== undefined && revision > projectedRevision;
      })
    ) {
      refreshChatScopeRevisioned(projectId, worktreeId);
    }
  }
  return false;
}

function orderAfterTabMove(
  tabs: readonly ChatTab[],
  fromTabId: string,
  dropTarget: ChatTabDropTarget | null,
): ChatTab[] | undefined {
  if (dropTarget?.tabId === fromTabId) return;
  const next = pinnedFirst(tabs);
  const fromIndex = next.findIndex((tab) => tab.id === fromTabId);
  if (fromIndex === -1) return;

  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return;

  let insertIndex = next.length;
  if (dropTarget !== null) {
    const anchorIndex = next.findIndex((tab) => tab.id === dropTarget.tabId);
    if (anchorIndex === -1) return;
    insertIndex = anchorIndex + (dropTarget.side === 'after' ? 1 : 0);
  }

  const pinnedCount = next.filter((tab) => tab.pinned === true).length;
  insertIndex = moved.pinned
    ? Math.min(insertIndex, pinnedCount)
    : Math.max(insertIndex, pinnedCount);
  if (insertIndex === fromIndex) return;

  next.splice(insertIndex, 0, moved);
  return next;
}

async function dispatchWorkflowTabChange(
  get: () => ChatState,
  target: ChatActionTarget,
  command: Extract<
    ChatCommand,
    { type: 'chat.reorder_tabs' | 'chat.patch_tab_settings' }
  >,
  expectedRevision?: number,
): Promise<boolean> {
  let committedRevision: number | undefined;
  const disposition = await get().dispatchChatCommand(target, command, {
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    failureNotice: TAB_ORDER_FAILURE_NOTICE,
    onResult: (result): void => {
      committedRevision = result.revision;
    },
  });
  if (disposition !== 'accepted' || committedRevision === undefined)
    return true;
  const { projectId, worktreeId } = target;
  const key = worktreeKey(target);
  const projected = get().chatStateSync[key];
  if (!projected || projected.phase === 'hydrating') return false;
  if (projected.revision != null && projected.revision >= committedRevision)
    return true;

  get().recoverChatScopeAfterReconnect(projectId, worktreeId);
  return waitForChatScopeLive(projectId, worktreeId, {
    minimumRevision: committedRevision,
  });
}

const workflowTabReorders = new Map<string, Promise<boolean | void>>();

function rememberClosedFileTabViewModes(
  projectId: string,
  worktreeId: string,
  closedTabs: readonly ChatTab[],
  sequence: number,
): void {
  for (const closed of closedTabs) {
    if (closed.kind !== 'file') continue;
    rememberClosedFileViewMode(
      { projectId, worktreeId, absolutePath: closed.filePath },
      closed.fileViewMode,
      { sequence, tabId: closed.id },
    );
  }
}

type SetChatState = Parameters<StateCreator<ChatState>>[0];

function tabNow(
  state: Pick<ChatState, 'worktreeChats'>,
  key: string,
  tabId: string,
): ChatTab | undefined {
  return state.worktreeChats[key]?.tabs.find(({ id }) => id === tabId);
}

const shownElsewhere = (state: ChatState, key: string, id: string): boolean =>
  Object.entries(state.worktreeChats).some(
    ([other, { tabs }]) =>
      other !== key &&
      other.startsWith(key.slice(0, key.indexOf('/') + 1)) &&
      tabs.some((tab) => tab.id === id),
  );

function hasUnsavedTextOf(tabId: string, absolutePath: string): boolean {
  if (!desktopFileSessionController.isDirty(tabId)) return false;
  const relativePath =
    desktopFileSessionController.getSession(tabId)?.request.relativePath;
  return (
    relativePath !== undefined &&
    `/${absolutePath.replace(/\\/g, '/')}`.endsWith(
      `/${relativePath.replace(/\\/g, '/')}`,
    )
  );
}

function undoFileTab(
  set: SetChatState,
  key: string,
  tabId: string,
  undo: (current: ChatTab) => ChatTab | null | 'accepted',
  returnTo?: string,
): void {
  let removed = false;
  set((state) => {
    const currentWc = state.worktreeChats[key];
    const current = tabNow(state, key, tabId);
    if (!currentWc || !current) return state;
    const result = undo(current);
    let next: ChatTab | null;
    if (result === 'accepted') {
      next = { ...current };
      delete next.pendingFilePick;
    } else next = result;
    if (next === current) return state;
    removed = next === null;
    const tabs = relabelFileTabs(
      currentWc.tabs.flatMap((tab) => {
        if (tab !== current) return [tab];
        return next ? [next] : [];
      }),
    );
    if (result === 'accepted') {
      const published = tabs.find((tab) => tab.id === tabId);
      if (published) recordAcceptedFilePick(current, published);
    }
    const activeTabId =
      next || currentWc.activeTabId !== tabId
        ? currentWc.activeTabId
        : ((tabs.find(({ id }) => id === returnTo) ?? tabs[0])?.id ?? '');
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]: { ...currentWc, tabs, activeTabId },
      },
    };
  });
  if (!removed) return;
  desktopFileSessionController.releaseTab(tabId);
  clearEditorScrollPosition(tabId);
  clearFileViewerScrollPosition(tabId);
}

function keepFileTab(set: SetChatState, key: string, tabId: string): void {
  set((state) => {
    const currentWc = state.worktreeChats[key];
    if (tabNow(state, key, tabId)?.unstoredFile === undefined || !currentWc)
      return state;
    const tabs = currentWc.tabs.map((tab) =>
      tab.id === tabId ? { ...tab, unstoredFile: 'kept' as const } : tab,
    );
    return {
      worktreeChats: { ...state.worktreeChats, [key]: { ...currentWc, tabs } },
    };
  });
}

function commitNewFileTab(
  get: () => ChatState,
  set: SetChatState,
  scope: { projectId: string; worktreeId: string },
  command: Extract<ChatCommand, { type: 'chat.create_file_tab' }>,
  returnTo: string | undefined,
  activationToken?: number,
): Promise<ChatCommandDisposition> {
  const key = worktreeKey(scope);
  let sent = false;
  let reason: string | undefined;
  const answer = {
    onSubmit: (): void => {
      sent = true;
    },
    onResult: (result: ChatCommandResult): void => {
      reason = result.outcome === 'rejected' ? result.reason : undefined;
    },
  };
  const creation =
    activationToken === undefined
      ? get().dispatchChatCommand(scope, command, {
          failureNotice: FILE_TAB_FAILURE_NOTICE,
          ...answer,
        })
      : dispatchFileTabCreation(get, scope, command, activationToken, answer);
  void creation.then((disposition) => {
    if (disposition === 'accepted') return;
    if (
      desktopFileSessionController.isDirty(command.tabId) ||
      (disposition === 'transport_failed' && !sent)
    )
      keepFileTab(set, key, command.tabId);
    else
      undoFileTab(
        set,
        key,
        command.tabId,
        (current) => (current.unstoredFile === undefined ? current : null),
        returnTo,
      );
    if (disposition !== 'rejected' || reason === undefined) return;
    const message = reason;
    set((state) =>
      withCommandFailedNotice(state.chatStateNotices, key, {
        kind: 'command_failed',
        title: FILE_TAB_FAILURE_NOTICE.title,
        message,
      }),
    );
  });
  return creation;
}

function dispatchFileTabCreation(
  get: () => ChatState,
  scope: { projectId: string; worktreeId: string },
  command: Extract<ChatCommand, { type: 'chat.create_file_tab' }>,
  activationToken: number,
  answer: Pick<ChatCommandDispatchOptions, 'onResult' | 'onSubmit'>,
): Promise<ChatCommandDisposition> {
  const { projectId, worktreeId } = scope;
  const release = (): void => {
    if (desktopFileSessionController.isDirty(command.tabId)) return;
    rollbackOptimisticActiveTabSelection(
      projectId,
      worktreeId,
      activationToken,
    );
  };
  const creation = get().dispatchChatCommand(
    { projectId, worktreeId },
    command,
    {
      reconcile: (result): void =>
        confirmOptimisticActiveTabSelection(
          projectId,
          worktreeId,
          activationToken,
          result.revision,
        ),
      rollback: release,
      failureNotice: FILE_TAB_FAILURE_NOTICE,
      ...answer,
    },
  );
  void creation.then((disposition) => {
    if (disposition !== 'accepted') release();
  });
  return creation;
}

function replacementTabCommand(
  tab: ChatTab,
): Extract<ChatCommand, { type: 'chat.create_tab' }> {
  return {
    type: 'chat.create_tab',
    tabId: tab.id,
    title: tab.title,
    ...(tab.providerType ? { providerType: tab.providerType } : {}),
    ...(tab.model ? { model: tab.model } : {}),
    ...(tab.modelConfig ? { modelConfig: tab.modelConfig } : {}),
    ...(tab.planMode ? { planMode: true } : {}),
    ...(tab.proposalMode ? { proposalMode: tab.proposalMode } : {}),
    ...(tab.pluginSelections ? { pluginSelections: tab.pluginSelections } : {}),
    ...(typeof tab.deferredToolsAllowed === 'boolean'
      ? { deferredToolsAllowed: tab.deferredToolsAllowed }
      : {}),
    ...(tab.interfaceMode ? { interfaceMode: tab.interfaceMode } : {}),
    ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
    ...(tab.approvalMode ? { approvalMode: tab.approvalMode } : {}),
    ...(tab.aiCreditsRouting ? { aiCreditsRouting: tab.aiCreditsRouting } : {}),
    ...(typeof tab.subscriptionBillingOverride === 'boolean'
      ? { subscriptionBillingOverride: tab.subscriptionBillingOverride }
      : {}),
  };
}

const loadActiveApprovalRequests = async (
  scope: ChatBackendScope,
): Promise<ApprovalRequestEvent[] | undefined> => {
  if (isPairedComputerId(scope.projectId)) return undefined;
  const lists = await Promise.all(
    [chatBackendFor(scope)].map(
      (backend) =>
        backend.approvals.pendingRequests?.(scope).catch(() => undefined) ??
        Promise.resolve(undefined),
    ),
  );
  return lists[0];
};

function recoverRevisionedPendingApprovals(
  state: ChatState,
  activeApprovalRequests: readonly ApprovalRequestEvent[] | undefined,
  projectId: string,
  worktreeId: string,
): Partial<ChatState> {
  const key = `${projectId}/${worktreeId}`;
  const chatState = state.worktreeChats[key];
  if (!chatState || !activeApprovalRequests) return {};
  const live = reconcileLivePendingApprovals(
    {},
    activeApprovalRequests,
    projectId,
    worktreeId,
    chatState,
  ).pendingApprovals;
  return {
    pendingApprovals: { ...live, ...state.pendingApprovals },
  };
}

function activateTabInChatState(
  wc: WorktreeChatState,
  tabId: string,
): WorktreeChatState {
  const targetTab = wc.tabs.find((t) => t.id === tabId);
  const currentActiveTab = wc.tabs.find((t) => t.id === wc.activeTabId);
  const lastActiveEditableChatId =
    targetTab && targetTab.kind !== 'file' && !targetTab.readOnly
      ? targetTab.id
      : currentActiveTab &&
          currentActiveTab.kind !== 'file' &&
          !currentActiveTab.readOnly
        ? currentActiveTab.id
        : wc.lastActiveEditableChatId;
  const lastActiveChatProvider =
    resolveTabProviderType(targetTab) ??
    resolveTabProviderType(currentActiveTab) ??
    wc.lastActiveChatProvider;
  return {
    ...wc,
    activeTabId: tabId,
    ...(lastActiveEditableChatId ? { lastActiveEditableChatId } : {}),
    ...(lastActiveChatProvider ? { lastActiveChatProvider } : {}),
  };
}

function dispatchRevisionedTabActivation(
  get: () => ChatState,
  sel: WorktreeSelection,
  tabId: string,
): Promise<void> {
  const activationToken = beginOptimisticActiveTabSelection(
    sel.projectId,
    sel.worktreeId,
    tabId,
  );
  return get()
    .dispatchChatCommand(
      sel,
      {
        type: 'chat.activate_tab',
        tabId,
      },
      {
        rollback: (): void =>
          rollbackOptimisticActiveTabSelection(
            sel.projectId,
            sel.worktreeId,
            activationToken,
          ),
        onResult: (result): void => {
          if (
            result.outcome !== 'applied' &&
            result.outcome !== 'already_applied'
          )
            return;
          confirmOptimisticActiveTabSelection(
            sel.projectId,
            sel.worktreeId,
            activationToken,
            result.revision,
          );
        },
      },
    )
    .then((disposition) => {
      if (disposition !== 'accepted') {
        rollbackOptimisticActiveTabSelection(
          sel.projectId,
          sel.worktreeId,
          activationToken,
        );
      }
    });
}

function attentionLandingTarget(
  state: ChatState,
  projectId: string,
  worktreeId: string,
  wc: WorktreeChatState,
  pending: Pick<ChatState, 'pendingQuestions' | 'pendingApprovals'> = state,
): AttentionLanding {
  return resolveAttentionLanding({
    projectId,
    worktreeId,
    tabs: wc.tabs,
    activeTabId: wc.activeTabId,
    hiddenChatTabIds: state.hiddenChatTabIds,
    pendingQuestions: pending.pendingQuestions,
    pendingApprovals: pending.pendingApprovals,
    pendingPlanExits: state.pendingPlanExits,
  });
}

function takesPendingAttentionLanding(
  state: ChatState,
  key: string,
  intent: WorktreeEntryIntent | null,
): intent is WorktreeEntryIntent {
  return (
    isCurrentWorktreeEntry(intent) &&
    intent.key === key &&
    state.selectedWorktree !== null &&
    worktreeKey(state.selectedWorktree) === key
  );
}

function applyPendingAttentionLanding(
  get: () => ChatState,
  set: (update: (state: ChatState) => Partial<ChatState>) => void,
  projectId: string,
  worktreeId: string,
  intent: WorktreeEntryIntent | null,
): void {
  const key = worktreeKey({ projectId, worktreeId });
  if (!takesPendingAttentionLanding(get(), key, intent)) return;
  let landedTabId: string | null = null;
  set((state) => {
    const wc = state.worktreeChats[key];
    if (!wc) return {};
    const landing: AttentionLanding =
      intent.explicitTabId !== undefined
        ? {
            tabId: wc.tabs.some((tab) => tab.id === intent.explicitTabId)
              ? intent.explicitTabId
              : null,
            attended: false,
          }
        : intent.attentionLanding
          ? attentionLandingTarget(state, projectId, worktreeId, wc)
          : NO_ATTENTION_LANDING;
    landedTabId = landing.tabId;
    settleWorktreeEntry(intent, wc.activeTabId, landing);
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]:
          landedTabId === null ? wc : activateTabInChatState(wc, landedTabId),
      },
    };
  });
  if (
    landedTabId !== null &&
    isScopeRevisionedLive(get(), projectId, worktreeId)
  ) {
    void dispatchRevisionedTabActivation(
      get,
      { projectId, worktreeId },
      landedTabId,
    );
  }
  get().acknowledgeSelectedWorktreeAttention();
}

function needsWorktreeSetup(get: () => ChatState, key: string): boolean {
  const chat = get().worktreeChats[key];
  return (
    revisionedSetupPendingKeys.has(key) &&
    chat !== undefined &&
    (speculativeHydrationKeys.has(key) || chat.tabs.length === 0)
  );
}

function joinWorktreeLoad(
  get: () => ChatState,
  target: WorktreeSelection,
  timeoutMs?: number,
): Promise<void> {
  const key = worktreeKey(target);
  return waitForWorktreeHydration(key, timeoutMs, () => {
    if (hydratedKeys.has(key) && needsWorktreeSetup(get, key)) {
      return get().loadTabsForTarget(target.projectId, target.worktreeId);
    }
    return undefined;
  });
}

async function finishRevisionedHydration(
  get: () => ChatState,
  set: (update: (state: ChatState) => Partial<ChatState>) => void,
  projectId: string,
  worktreeId: string,
  approvals:
    | readonly ApprovalRequestEvent[]
    | undefined
    | Promise<ApprovalRequestEvent[] | undefined>,
): Promise<void> {
  const key = worktreeKey({ projectId, worktreeId });
  revisionedSetupPendingKeys.delete(key);
  speculativeHydrationKeys.delete(key);
  emptyBadgeReads.delete(key);
  await runRevisionedPostHydration(get, projectId, worktreeId);
  const activeApprovalRequests = await approvals;
  set((state) =>
    recoverRevisionedPendingApprovals(
      state,
      activeApprovalRequests,
      projectId,
      worktreeId,
    ),
  );
}

function resolveTabExecutionHarness(
  tab: ChatTab,
): 'claude' | 'codex' | 'cursor' | 'copilot' | 'antigravity' | 'opencode' {
  return (
    tab.executionHarness ??
    (tab.model ? getExecutionHarnessForModel(tab.model) : undefined) ??
    (resolveTabProviderType(tab) === 'codex' ? 'codex' : 'claude')
  );
}

async function withContinueStepTimeout<T>(
  promise: Promise<T>,
  timeoutMessage: string,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(timeoutMessage));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export const createTabsSlice: StateCreator<ChatState, [], [], ChatTabsSlice> = (
  set,
  get,
) => ({
  selectedWorktree: null,

  selectedWorktreeBeforeStandaloneChat: null,

  pairedChatSelection: null,

  worktreeChats: {},

  closingChatTabs: {},

  hiddenChatTabIds: new Set<string>(),

  setHiddenChatTabIds: (ids: ReadonlySet<string>): void => {
    set((state) => {
      const current = state.hiddenChatTabIds;
      if (
        current.size === ids.size &&
        Array.from(ids).every((id) => current.has(id))
      ) {
        return state;
      }
      return { hiddenChatTabIds: new Set(ids) };
    });
  },

  recordAgentArtifactCarry: (target, userMessageId, receipts): void => {
    get().recordAgentArtifactCarryForTurns(target, [
      { userMessageId, receipts },
    ]);
  },

  recordAgentArtifactCarryForTurns: (target, records): void => {
    if (records.every((record) => record.receipts.length === 0)) return;
    const key = `${target.projectId}/${target.worktreeId}`;
    let nextCarry: ChatTab['agentArtifactCarryByTurn'];
    set((state) => {
      const current = state.worktreeChats[key];
      if (!current) return state;
      let changed = false;
      const tabs = current.tabs.map((tab) => {
        if (tab.id !== target.chatId || tab.kind === 'file') return tab;
        const compactedCarry = mergeAgentArtifactCarryRecords(tab, records);
        if (!compactedCarry) return tab;
        changed = true;
        nextCarry = compactedCarry;
        return {
          ...tab,
          agentArtifactCarryByTurn: nextCarry,
        };
      });
      if (!changed) return state;
      const updated = { ...current, tabs };
      return { worktreeChats: { ...state.worktreeChats, [key]: updated } };
    });
    if (!nextCarry) return;
    if (isScopeRevisionedLive(get(), target.projectId, target.worktreeId)) {
      void get().dispatchChatCommand(
        { projectId: target.projectId, worktreeId: target.worktreeId },
        {
          type: 'chat.patch_tab_settings',
          tabId: target.chatId,
          patch: { agentArtifactCarryByTurn: nextCarry },
        },
      );
    }
  },

  selectWorktree: (projectId, worktreeId, options): void => {
    if (isPairedComputerId(projectId) || isPairedComputerId(worktreeId)) {
      get().openPairedChat(projectId, worktreeId);
      return;
    }
    flushPendingChatDraftWrites();
    if (
      !canNavigateToWorktreeFromSidebarItems(
        useProjectsStore.getState().projects,
        projectId,
        worktreeId,
        useProjectsStore.getState().hasHydratedProjects,
      )
    ) {
      return;
    }

    const key = `${projectId}/${worktreeId}`;
    markWorktreeDiffStatsActivity(projectId, worktreeId);

    useStartupResumeStore.getState().clearOffer();

    const previous = get().selectedWorktree;
    if (get().pairedChatSelection !== null) set({ pairedChatSelection: null });
    const isNewSelection =
      !previous ||
      previous.projectId !== projectId ||
      previous.worktreeId !== worktreeId;
    if (isNewSelection) {
      useProjectsStore
        .getState()
        .requestScrollToWorktree(projectId, worktreeId);
    }

    const nextBefore: WorktreeSelection | null = isCoworkChatTarget(projectId)
      ? previous && !isCoworkChatTarget(previous.projectId)
        ? previous
        : get().selectedWorktreeBeforeStandaloneChat
      : null;

    if (isNewSelection) {
      beginWorktreeEntry(
        key,
        options?.attentionLanding === true &&
          options.newlyCreated !== true &&
          !isBotProjectId(projectId) &&
          !isPipelineEditorChatTarget(projectId, worktreeId),
      );
    }
    const entryIntent = getWorktreeEntry(key);
    const landsNow =
      isCurrentWorktreeEntry(entryIntent) &&
      get().worktreeChats[key] !== undefined &&
      hydratedKeys.has(key) &&
      !loadingKeys.has(key) &&
      !revisionedSetupPendingKeys.has(key);

    let acknowledgedChatId: string | undefined;
    let landedTabId: string | null = null;
    set((state) => {
      const beforeUpdate =
        nextBefore !== state.selectedWorktreeBeforeStandaloneChat
          ? { selectedWorktreeBeforeStandaloneChat: nextBefore }
          : {};

      const selectedWc = state.worktreeChats[key];
      if (!selectedWc) {
        return {
          selectedWorktree: { projectId, worktreeId },
          ...beforeUpdate,
        };
      }
      const landing =
        landsNow && entryIntent?.attentionLanding === true
          ? attentionLandingTarget(state, projectId, worktreeId, selectedWc)
          : NO_ATTENTION_LANDING;
      landedTabId = landing.tabId;
      if (landsNow && entryIntent !== null) {
        settleWorktreeEntry(entryIntent, selectedWc.activeTabId, landing);
      }
      const wc =
        landedTabId === null
          ? selectedWc
          : activateTabInChatState(selectedWc, landedTabId);

      const canMarkRead =
        !hasPendingAttentionLanding(key) &&
        useNavigationStore.getState().activePage === 'main' &&
        !isCoworkChatTarget(projectId);

      const activeTab = wc.tabs.find((t) => t.id === wc.activeTabId);
      const activeTabVisible =
        activeTab !== undefined && !state.hiddenChatTabIds.has(activeTab.id);
      const needsTabClear =
        canMarkRead &&
        activeTabVisible &&
        tabNeedsVisibleAcknowledgement(activeTab);
      if (needsTabClear) acknowledgedChatId = activeTab.id;

      const dismissedAt = Date.now();
      const tabs = needsTabClear
        ? wc.tabs.map((t) =>
            t.id === wc.activeTabId
              ? {
                  ...t,
                  unread: false,
                  ...(preservesLandedAttention(key, t.id)
                    ? {}
                    : { attentionDismissedAt: dismissedAt }),
                }
              : t,
          )
        : wc.tabs;
      const updated = needsTabClear ? { ...wc, tabs } : wc;

      const stillNeedsAttention = tabsStillNeedAttention(updated.tabs);
      const nextUnread =
        canMarkRead && !stillNeedsAttention && state.unreadWorktreeKeys.has(key)
          ? new Set(
              Array.from(state.unreadWorktreeKeys).filter((k) => k !== key),
            )
          : state.unreadWorktreeKeys;

      if (
        !needsTabClear &&
        landedTabId === null &&
        nextUnread === state.unreadWorktreeKeys
      ) {
        return {
          selectedWorktree: { projectId, worktreeId },
          ...beforeUpdate,
        };
      }

      return {
        selectedWorktree: { projectId, worktreeId },
        ...(needsTabClear || landedTabId !== null
          ? { worktreeChats: { ...state.worktreeChats, [key]: updated } }
          : {}),
        unreadWorktreeKeys: nextUnread,
        ...beforeUpdate,
      };
    });

    if (
      landedTabId !== null &&
      isScopeRevisionedLive(get(), projectId, worktreeId)
    ) {
      void dispatchRevisionedTabActivation(
        get,
        { projectId, worktreeId },
        landedTabId,
      );
    }

    if (
      acknowledgedChatId &&
      !isPairedComputerId(projectId) &&
      isScopeRevisionedLive(get(), projectId, worktreeId)
    ) {
      void Promise.all([
        get().dispatchChatCommand(
          { projectId, worktreeId },
          { type: 'chat.mark_read', chatId: acknowledgedChatId },
        ),
        ...(preservesLandedAttention(key, acknowledgedChatId)
          ? []
          : [
              get().dispatchChatCommand(
                { projectId, worktreeId },
                { type: 'chat.dismiss_attention', chatId: acknowledgedChatId },
              ),
            ]),
      ]);
    }

    recordWorktreeChatTouch(key);
    scheduleIdleChatUnload();

    const approvalCacheKey = approvalDefaultCacheKey(projectId, worktreeId);
    if (!(approvalCacheKey in get().approvalDefaultsCache)) {
      void get().fetchApprovalDefault(projectId, worktreeId);
    }

    if (options?.newlyCreated) {
      const cachedApprovalMode = get().approvalDefaultsCache[approvalCacheKey];
      const starter =
        get().modelDefaults !== null && cachedApprovalMode !== undefined
          ? get().ensureWorktreeHasChatTab(
              { projectId, worktreeId },
              {
                eager: true,
                approvalMode: cachedApprovalMode,
                approvalModeProvisional: true,
              },
            )
          : Promise.all([
              get().ensureModelDefaultsLoaded(),
              get().fetchApprovalDefault(projectId, worktreeId, {
                forceFresh: true,
              }),
            ]).then(([, approvalMode]) =>
              get().ensureWorktreeHasChatTab(
                { projectId, worktreeId },
                { eager: true, approvalMode },
              ),
            );
      void starter.catch(() => {});
    }

    if (options?.deferTabLoad !== true) {
      void get().loadTabs();
    }
    if (isCoworkChatTarget(projectId) || isPairedComputerId(projectId)) {
      void window.api.github.setForegroundWorktree({
        projectId: null,
        worktreeId: null,
      });
    } else {
      void window.api.github.setForegroundWorktree({
        projectId,
        worktreeId,
      });
      void window.api.github.requestFastRefresh({
        projectId,
        worktreeId,
        skipIfFresh: false,
      });
    }
    if (
      !isBotProjectId(projectId) &&
      !isWebCoreScope(projectId) &&
      !isPairedComputerId(projectId)
    ) {
      void window.api.savePreferences({
        lastSelectedWorktreeProjectId: projectId,
        lastSelectedWorktreeId: worktreeId,
        lastActiveContext: isCoworkChatTarget(projectId)
          ? { kind: 'cowork', workspaceId: projectId, workEntryId: worktreeId }
          : { kind: 'worktree', workspaceId: projectId, worktreeId },
      });
    }
  },

  deselectWorktree: (): void => {
    cancelWorktreeEntry();
    set({ selectedWorktree: null, pairedChatSelection: null });
    scheduleIdleChatUnload();
    void window.api.github.setForegroundWorktree({
      projectId: null,
      worktreeId: null,
    });
  },

  openPairedChat: (projectId, worktreeId): void => {
    if (
      !isPairedChatScope(projectId, worktreeId) ||
      !canOpenPairedComputerTask(projectId)
    )
      return;
    flushPendingChatDraftWrites();
    if (get().selectedWorktree !== null) get().deselectWorktree();
    const current = get().pairedChatSelection;
    if (current?.projectId !== projectId || current.worktreeId !== worktreeId) {
      set({ pairedChatSelection: { projectId, worktreeId } });
    }
    recordWorktreeChatTouch(`${projectId}/${worktreeId}`);
    scheduleIdleChatUnload();
    const key = `${projectId}/${worktreeId}`;
    const load = get().loadTabs();
    trackPairedRead(key, load);
    void load.then(() => {
      const open = get().pairedChatSelection;
      if (open?.projectId !== projectId || open.worktreeId !== worktreeId)
        return;
      get().acknowledgeSelectedWorktreeAttention();
      if (
        get().worktreeChats[key] === undefined &&
        get().chatStateSync[key] === undefined &&
        canOpenPairedComputerTask(projectId)
      )
        trackPairedRead(key, get().loadTabs());
    });
  },

  loadTabs: async (): Promise<void> => {
    const sel = activeChatSelection(get());
    if (!sel) return;

    const key = worktreeKey(sel);
    const entryIntent = getWorktreeEntry(key);
    restoreUnsavedChats(sel);

    if (loadingKeys.has(key)) {
      await joinWorktreeLoad(get, sel, Number.POSITIVE_INFINITY);
      applyPendingAttentionLanding(
        get,
        set,
        sel.projectId,
        sel.worktreeId,
        entryIntent,
      );
      return;
    }
    if (hydratedKeys.has(key)) {
      if (
        get().worktreeChats[key] &&
        isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)
      ) {
        loadingKeys.add(key);
        try {
          if (revisionedSetupPendingKeys.has(key)) {
            await finishRevisionedHydration(
              get,
              set,
              sel.projectId,
              sel.worktreeId,
              loadActiveApprovalRequests(sel),
            );
            applyPendingAttentionLanding(
              get,
              set,
              sel.projectId,
              sel.worktreeId,
              entryIntent,
            );
          } else {
            if (!isPairedComputerId(sel.projectId)) {
              await get().ensureWorktreeHasChatTab(sel, {
                preserveActiveTab: true,
              });
            }
          }
        } finally {
          loadingKeys.delete(key);
        }
      }
      return;
    }
    loadingKeys.add(key);

    try {
      const activeApprovalRequestsPromise = loadActiveApprovalRequests(sel);
      if (revisionedChatStateSupported()) {
        const revisioned = await get().hydrateChatScopeRevisioned(
          sel.projectId,
          sel.worktreeId,
        );
        if (revisioned !== 'unavailable') {
          if (revisioned === 'installed') {
            await finishRevisionedHydration(
              get,
              set,
              sel.projectId,
              sel.worktreeId,
              activeApprovalRequestsPromise,
            );
            applyPendingAttentionLanding(
              get,
              set,
              sel.projectId,
              sel.worktreeId,
              entryIntent,
            );
          }
          return;
        }
      }

      const modelDefaults = await get().ensureModelDefaultsLoaded();

      const [file, active, queueSnapshots, activeApprovalRequests] =
        await Promise.all([
          chatBackendFor(sel).chat.loadTabs({
            projectId: sel.projectId,
            worktreeId: sel.worktreeId,
            ...(isSentinelWriteAllowed(sel.projectId, sel.worktreeId)
              ? { establishRendererMergeBase: true }
              : {}),
          }),
          chatBackendFor(sel).chat.activeSessions({
            projectId: sel.projectId,
            worktreeId: sel.worktreeId,
          }),
          chatBackendFor(sel).chat.getChatQueueSnapshot
            ? chatBackendFor(sel).chat.getChatQueueSnapshot({
                projectId: sel.projectId,
                worktreeId: sel.worktreeId,
              })
            : Promise.resolve<ChatQueueUpdatedEvent[]>([]),
          activeApprovalRequestsPromise,
        ]);
      const queuedByChatId = new Map(
        queueSnapshots.map((snapshot) => [
          snapshot.chatId,
          hostQueueViewsToQueuedMessages(snapshot.queue),
        ]),
      );

      const {
        model: defaultModel,
        providerType: configuredDefaultProviderType,
        thinkingLevel: defaultThinking,
        modelConfig: defaultModelConfig,
      } = resolveTabDefaults(sel.projectId, modelDefaults);
      const rawDefaultPluginSelections = getDefaultPlugins(
        sel.projectId,
        sel.worktreeId,
        get().worktreeDefaultPlugins,
      );
      const defaultProviderType = defaultModel
        ? (getProviderForModel(defaultModel) ?? configuredDefaultProviderType)
        : configuredDefaultProviderType;
      const defaultPluginSelections = sanitizePluginSelectionsWithCachedSupport(
        rawDefaultPluginSelections,
        defaultProviderType,
      );
      const chatState = fromPersistedTabs(
        file,
        defaultPluginSelections,
        defaultModel,
        defaultThinking,
        resolveDefaultChatInterfaceMode(sel.projectId, modelDefaults),
        defaultModelConfig,
        resolveDeferredToolsAllowedDefault(
          sel.projectId,
          sel.worktreeId,
          get().deferredToolsDefaults,
        ),
        resolveBillingSeed(modelDefaults, sel.projectId),
        defaultProviderType,
        true,
        newChatPluginDefaultsStamp(sel.projectId),
      );

      const hydratedPendingQuestions = hydratePendingQuestionsFromFile(
        file,
        sel.projectId,
        sel.worktreeId,
        chatState,
      );
      const persistedPendingApprovals = hydratePendingApprovalsFromFile(
        file,
        sel.projectId,
        sel.worktreeId,
        chatState,
      );
      const liveApprovalState = activeApprovalRequests
        ? reconcileLivePendingApprovals(
            persistedPendingApprovals,
            activeApprovalRequests,
            sel.projectId,
            sel.worktreeId,
            chatState,
          )
        : {
            pendingApprovals: persistedPendingApprovals,
            removedStaleApprovals: false,
          };
      const hydratedPendingApprovals = liveApprovalState.pendingApprovals;
      const { removedStaleApprovals } = liveApprovalState;
      if (removedStaleApprovals) {
        chatState.tabs = closeTimersForRemovedApprovals(
          chatState.tabs,
          persistedPendingApprovals,
          hydratedPendingApprovals,
        );
      }
      const restored = restoreStreamingTabs(
        chatState.tabs,
        active,
        Date.now(),
        {
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          pendingQuestions: hydratedPendingQuestions,
          pendingApprovals: hydratedPendingApprovals,
        },
      );
      chatState.tabs = restored.tabs;
      const preservedAnyOnRestore = restored.preservedAnyOnRestore;

      const mergedChatState = mergeHydratedWorktreeChatState(
        chatState,
        get().worktreeChats[key],
        file.tabs.length === 0,
      );
      mergedChatState.chatState.tabs = attachHostQueueMirror(
        mergedChatState.chatState.tabs,
        queuedByChatId,
      );
      mergedChatState.chatState.tabs =
        attachHostQueueSummariesFromQueueSnapshots(
          mergedChatState.chatState.tabs,
          queueSnapshots,
        );
      hydratedKeys.add(key);
      recordWorktreeChatTouch(key);

      let landedTabId: string | null = null;
      let settledEntry = false;
      set((state) => {
        const nextPendingQuestions = {
          ...state.pendingQuestions,
          ...hydratedPendingQuestions,
        };
        const nextPendingApprovals = {
          ...state.pendingApprovals,
          ...hydratedPendingApprovals,
        };
        if (takesPendingAttentionLanding(state, key, entryIntent)) {
          settledEntry = true;
          const landing: AttentionLanding =
            entryIntent.explicitTabId !== undefined
              ? {
                  tabId: mergedChatState.chatState.tabs.some(
                    (tab) => tab.id === entryIntent.explicitTabId,
                  )
                    ? entryIntent.explicitTabId
                    : null,
                  attended: false,
                }
              : entryIntent.attentionLanding
                ? attentionLandingTarget(
                    state,
                    sel.projectId,
                    sel.worktreeId,
                    mergedChatState.chatState,
                    {
                      pendingQuestions: nextPendingQuestions,
                      pendingApprovals: nextPendingApprovals,
                    },
                  )
                : NO_ATTENTION_LANDING;
          landedTabId = landing.tabId;
          settleWorktreeEntry(
            entryIntent,
            mergedChatState.chatState.activeTabId,
            landing,
          );
        }
        const installedChatState =
          landedTabId === null
            ? mergedChatState.chatState
            : activateTabInChatState(mergedChatState.chatState, landedTabId);
        const visibleKey = getVisibleWorktreeKey(activeChatSelection(state));
        const {
          chatState: chatStateWithQuestionAttention,
          hasUnreadPendingQuestion,
        } = derivePendingQuestionUnreadState(
          installedChatState,
          nextPendingQuestions,
          sel.projectId,
          sel.worktreeId,
          key === visibleKey ? installedChatState.activeTabId : undefined,
        );
        const nextUnread =
          hasUnreadPendingQuestion && !state.unreadWorktreeKeys.has(key)
            ? new Set(Array.from(state.unreadWorktreeKeys).concat(key))
            : state.unreadWorktreeKeys;

        let nextPersistedBadges = state.persistedWorktreeBadges;
        if (nextPersistedBadges[key] !== undefined) {
          nextPersistedBadges = { ...nextPersistedBadges };
          delete nextPersistedBadges[key];
        }

        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: chatStateWithQuestionAttention,
          },
          pendingQuestions: nextPendingQuestions,
          pendingApprovals: nextPendingApprovals,
          unreadWorktreeKeys: nextUnread,
          persistedWorktreeBadges: nextPersistedBadges,
        };
      });
      if (settledEntry) {
        get().acknowledgeSelectedWorktreeAttention();
      }
      if (
        file.tabs.length === 0 &&
        mergedChatState.chatState.tabs.length === 1
      ) {
        await applyResolvedApprovalModeForNewTab(
          sel,
          mergedChatState.chatState.tabs[0].id,
          set,
          get,
        );
      }
      useActivityStore
        .getState()
        .reconstructFromMessages(
          sel.projectId,
          sel.worktreeId,
          mergedChatState.chatState.tabs,
        );

      if (
        file.tabs.length === 0 &&
        mergedChatState.chatState.tabs.length === 1
      ) {
        const initialTab = mergedChatState.chatState.tabs[0];
        scheduleEmptyTabPluginSelectionSanitization({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId: initialTab.id,
          providerType: resolveDiscoveryProviderType(initialTab),
        });
        requestTabDiscovery({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId: initialTab.id,
          pluginSelections: initialTab.pluginSelections,
          providerType: resolveDiscoveryProviderType(initialTab),
        });
      } else {
        const activeTab = mergedChatState.chatState.tabs.find(
          (tab) => tab.id === mergedChatState.chatState.activeTabId,
        );
        if (
          activeTab &&
          shouldRequestVisibleTabDiscovery({
            chatId: activeTab.id,
            tab: activeTab,
            tabDiscoveryLoading: get().tabDiscoveryLoading,
          })
        ) {
          requestTabDiscovery({
            projectId: sel.projectId,
            worktreeId: sel.worktreeId,
            chatId: activeTab.id,
            pluginSelections:
              activeTab.pluginSelections ?? defaultPluginSelections,
            providerType: resolveDiscoveryProviderType(activeTab),
          });
        }
      }

      if (
        preservedAnyOnRestore ||
        mergedChatState.chatState.tabs.some((t) => t.status === 'streaming')
      ) {
        scheduleStreamingVerification();
      }
    } catch (error) {
      reportClientAppError(error, { source: 'chat_tabs.hydrate_selected' });
      await applyFallbackWorktreeChatState(sel.projectId, sel.worktreeId);
      // eslint-disable-next-line no-console
      console.error(
        `[chatStore] Failed to hydrate chat tabs for ${key}; using fallback tab`,
        error,
      );
    } finally {
      loadingKeys.delete(key);
      scheduleIdleChatUnload();
    }
  },

  loadTabsForTarget: async (projectId, worktreeId, defaults): Promise<void> => {
    const sel = { projectId, worktreeId };
    const key = worktreeKey(sel);
    restoreUnsavedChats(sel);

    if (loadingKeys.has(key)) {
      await joinWorktreeLoad(get, sel, Number.POSITIVE_INFINITY);
      return;
    }
    if (hydratedKeys.has(key)) {
      if (
        get().worktreeChats[key] &&
        isScopeRevisionedLive(get(), projectId, worktreeId)
      ) {
        loadingKeys.add(key);
        try {
          if (revisionedSetupPendingKeys.has(key)) {
            await finishRevisionedHydration(
              get,
              set,
              projectId,
              worktreeId,
              loadActiveApprovalRequests({ projectId }),
            );
          } else {
            await get().ensureWorktreeHasChatTab(sel, {
              preserveActiveTab: true,
            });
          }
        } finally {
          loadingKeys.delete(key);
        }
      }
      return;
    }
    loadingKeys.add(key);

    try {
      const activeApprovalRequestsPromise = loadActiveApprovalRequests({
        projectId,
      });
      if (revisionedChatStateSupported()) {
        const revisioned = await get().hydrateChatScopeRevisioned(
          projectId,
          worktreeId,
        );
        if (revisioned !== 'unavailable') {
          if (revisioned === 'installed') {
            await finishRevisionedHydration(
              get,
              set,
              projectId,
              worktreeId,
              activeApprovalRequestsPromise,
            );
          }
          return;
        }
      }

      const modelDefaults = await get().ensureModelDefaultsLoaded();

      const [file, active, queueSnapshots, activeApprovalRequests] =
        await Promise.all([
          chatBackendFor({ projectId }).chat.loadTabs({
            projectId,
            worktreeId,
            ...(isSentinelWriteAllowed(projectId, worktreeId)
              ? { establishRendererMergeBase: true }
              : {}),
          }),
          defaults?.skipActiveSessions === true
            ? Promise.resolve<ChatActiveSessions>({ activeChatIds: [] })
            : chatBackendFor({ projectId }).chat.activeSessions({
                projectId,
                worktreeId,
              }),
          chatBackendFor({ projectId }).chat.getChatQueueSnapshot
            ? chatBackendFor({ projectId }).chat.getChatQueueSnapshot({
                projectId,
                worktreeId,
              })
            : Promise.resolve<ChatQueueUpdatedEvent[]>([]),
          activeApprovalRequestsPromise,
        ]);
      const queuedByChatId = new Map(
        queueSnapshots.map((snapshot) => [
          snapshot.chatId,
          hostQueueViewsToQueuedMessages(snapshot.queue),
        ]),
      );

      const resolvedDefaults = resolveTabDefaults(projectId, modelDefaults);
      const defaultModel = defaults?.model ?? resolvedDefaults.model;
      const rawDefaultPluginSelections =
        defaults?.pluginSelections ??
        getDefaultPlugins(projectId, worktreeId, get().worktreeDefaultPlugins);
      const defaultProviderType = defaultModel
        ? (getProviderForModel(defaultModel) ??
          (defaults?.model === undefined
            ? resolvedDefaults.providerType
            : undefined))
        : resolvedDefaults.providerType;
      const defaultPluginSelections = sanitizePluginSelectionsWithCachedSupport(
        rawDefaultPluginSelections,
        defaultProviderType,
      );
      const chatState = fromPersistedTabs(
        file,
        defaultPluginSelections,
        defaultModel,
        defaults?.thinkingLevel ?? resolvedDefaults.thinkingLevel,
        defaults?.defaultChatInterfaceMode ??
          resolveDefaultChatInterfaceMode(projectId, modelDefaults),
        defaults?.modelConfig ?? resolvedDefaults.modelConfig,
        defaults?.deferredToolsAllowed ??
          resolveDeferredToolsAllowedDefault(
            projectId,
            worktreeId,
            get().deferredToolsDefaults,
          ),
        resolveBillingSeed(modelDefaults, projectId),
        defaultProviderType,
        true,
        newChatPluginDefaultsStamp(projectId),
      );
      if (isPipelineEditorChatTarget(projectId, worktreeId)) {
        chatState.tabs = chatState.tabs.map((tab) => {
          const healed = {
            ...tab,
            pluginSelections: withRequiredPipelineEditorSkill(
              tab.pluginSelections,
            ),
          };
          if (isTerminalBackedInterfaceMode(healed.interfaceMode)) {
            delete healed.interfaceMode;
          }
          return healed;
        });
      }
      const hydratedPendingQuestions = hydratePendingQuestionsFromFile(
        file,
        projectId,
        worktreeId,
        chatState,
      );
      const persistedPendingApprovals = hydratePendingApprovalsFromFile(
        file,
        projectId,
        worktreeId,
        chatState,
      );
      const liveApprovalState = activeApprovalRequests
        ? reconcileLivePendingApprovals(
            persistedPendingApprovals,
            activeApprovalRequests,
            projectId,
            worktreeId,
            chatState,
          )
        : {
            pendingApprovals: persistedPendingApprovals,
            removedStaleApprovals: false,
          };
      const hydratedPendingApprovals = liveApprovalState.pendingApprovals;
      const { removedStaleApprovals } = liveApprovalState;
      if (removedStaleApprovals) {
        chatState.tabs = closeTimersForRemovedApprovals(
          chatState.tabs,
          persistedPendingApprovals,
          hydratedPendingApprovals,
        );
      }
      const restored = restoreStreamingTabs(
        chatState.tabs,
        active,
        Date.now(),
        {
          projectId,
          worktreeId,
          pendingQuestions: hydratedPendingQuestions,
          pendingApprovals: hydratedPendingApprovals,
        },
      );
      chatState.tabs = restored.tabs;
      const mergedChatState = mergeHydratedWorktreeChatState(
        chatState,
        get().worktreeChats[key],
        file.tabs.length === 0,
      );
      mergedChatState.chatState.tabs = attachHostQueueMirror(
        mergedChatState.chatState.tabs,
        queuedByChatId,
      );
      mergedChatState.chatState.tabs =
        attachHostQueueSummariesFromQueueSnapshots(
          mergedChatState.chatState.tabs,
          queueSnapshots,
        );
      hydratedKeys.add(key);
      recordWorktreeChatTouch(key);

      set((state) => {
        const nextPendingQuestions = {
          ...state.pendingQuestions,
          ...hydratedPendingQuestions,
        };
        const nextPendingApprovals = {
          ...state.pendingApprovals,
          ...hydratedPendingApprovals,
        };
        const visibleKey = getVisibleWorktreeKey(activeChatSelection(state));
        const {
          chatState: chatStateWithQuestionAttention,
          hasUnreadPendingQuestion,
        } = derivePendingQuestionUnreadState(
          mergedChatState.chatState,
          nextPendingQuestions,
          projectId,
          worktreeId,
          key === visibleKey
            ? mergedChatState.chatState.activeTabId
            : undefined,
        );
        const nextUnread =
          hasUnreadPendingQuestion && !state.unreadWorktreeKeys.has(key)
            ? new Set(Array.from(state.unreadWorktreeKeys).concat(key))
            : state.unreadWorktreeKeys;

        let nextPersistedBadges = state.persistedWorktreeBadges;
        if (nextPersistedBadges[key] !== undefined) {
          nextPersistedBadges = { ...nextPersistedBadges };
          delete nextPersistedBadges[key];
        }

        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: chatStateWithQuestionAttention,
          },
          pendingQuestions: nextPendingQuestions,
          pendingApprovals: nextPendingApprovals,
          unreadWorktreeKeys: nextUnread,
          persistedWorktreeBadges: nextPersistedBadges,
        };
      });

      if (
        file.tabs.length === 0 &&
        mergedChatState.chatState.tabs.length === 1
      ) {
        await applyResolvedApprovalModeForNewTab(
          { projectId, worktreeId },
          mergedChatState.chatState.tabs[0].id,
          set,
          get,
        );
      }

      useActivityStore
        .getState()
        .reconstructFromMessages(
          projectId,
          worktreeId,
          mergedChatState.chatState.tabs,
        );

      const loadedActiveTab = mergedChatState.chatState.tabs.find(
        (tab) => tab.id === mergedChatState.chatState.activeTabId,
      );
      if (loadedActiveTab) {
        triggerPlanDetectionScan(loadedActiveTab, projectId, worktreeId);
      }

      const activeTab = mergedChatState.chatState.tabs.find(
        (tab) => tab.id === mergedChatState.chatState.activeTabId,
      );
      if (
        activeTab &&
        file.tabs.length === 0 &&
        mergedChatState.chatState.tabs.length === 1
      ) {
        scheduleEmptyTabPluginSelectionSanitization({
          projectId,
          worktreeId,
          chatId: activeTab.id,
          providerType: resolveDiscoveryProviderType(activeTab),
        });
      }
      if (
        activeTab &&
        (file.tabs.length === 0 ||
          shouldRequestVisibleTabDiscovery({
            chatId: activeTab.id,
            tab: activeTab,
            tabDiscoveryLoading: get().tabDiscoveryLoading,
          }))
      ) {
        requestTabDiscovery({
          projectId,
          worktreeId,
          chatId: activeTab.id,
          pluginSelections:
            activeTab.pluginSelections ?? defaultPluginSelections,
          providerType: resolveDiscoveryProviderType(activeTab),
        });
      }

      if (
        restored.preservedAnyOnRestore ||
        mergedChatState.chatState.tabs.some((t) => t.status === 'streaming')
      ) {
        scheduleStreamingVerification();
      }
    } catch (error) {
      reportClientAppError(error, { source: 'chat_tabs.hydrate_target' });
      await applyFallbackWorktreeChatState(projectId, worktreeId);
      // eslint-disable-next-line no-console
      console.error(
        `[chatStore] Failed to hydrate chat tabs for ${key}; using fallback tab`,
        error,
      );
    } finally {
      loadingKeys.delete(key);
      scheduleIdleChatUnload();
    }
  },

  ensureSelectedWorktreeTabsLoaded: async (
    timeoutMs = 5000,
  ): Promise<boolean> => {
    const sel = get().selectedWorktree;
    if (!sel) {
      return false;
    }

    const key = worktreeKey(sel);
    const deadline = Date.now() + timeoutMs;
    if (
      hydratedKeys.has(key) &&
      (loadingKeys.has(key) || needsWorktreeSetup(get, key))
    ) {
      await joinWorktreeLoad(get, sel, timeoutMs);
      return (
        Date.now() < deadline && hydratedKeys.has(key) && !loadingKeys.has(key)
      );
    }

    while (!hydratedKeys.has(key)) {
      if (Date.now() >= deadline) return false;
      await waitForHydrationSetup(get().loadTabs(), deadline);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      if (hydratedKeys.has(key)) break;
      if (!loadingKeys.has(key)) return false;
      await delay(Math.min(50, remaining));
    }

    return Date.now() < deadline && !loadingKeys.has(key);
  },

  loadAllWorktreeTabs: async (worktrees, options): Promise<void> => {
    const forBadges = options?.forBadges === true;
    const waitForRequested = async (): Promise<void> => {
      await Promise.all(
        worktrees.map((wt) =>
          forBadges
            ? waitForWorktreeHydration(worktreeKey(wt))
            : joinWorktreeLoad(get, wt),
        ),
      );
    };
    const toLoad = worktrees.filter((wt) => {
      const key = `${wt.projectId}/${wt.worktreeId}`;
      return !hydratedKeys.has(key) && !loadingKeys.has(key);
    });
    if (toLoad.length === 0) {
      return waitForRequested();
    }

    const markedKeys = new Set<string>();

    try {
      const modelDefaults = await get().ensureModelDefaultsLoaded();
      const approvalRequestsByAuthority = new Map<
        string,
        Promise<ApprovalRequestEvent[] | undefined>
      >();
      const getApprovalRequestsFor = (
        scope: ChatBackendScope,
      ): Promise<ApprovalRequestEvent[] | undefined> => {
        const authorityKey = chatApprovalAuthorityKey(scope);
        const existing = approvalRequestsByAuthority.get(authorityKey);
        if (existing) return existing;
        const pending = loadActiveApprovalRequests(scope);
        approvalRequestsByAuthority.set(authorityKey, pending);
        return pending;
      };

      const queuedByWorktreeKey = new Map<
        string,
        Map<string, ReturnType<typeof hostQueueViewsToQueuedMessages>>
      >();
      const waitingSnapshotsByWorktreeKey = new Map<
        string,
        ChatQueueUpdatedEvent[]
      >();
      const rawResults: Array<HydratedWorktreeTabsResult | null> =
        await mapWithConcurrency(
          toLoad,
          CHAT_HYDRATION_CONCURRENCY,
          async (wt) => {
            const key = `${wt.projectId}/${wt.worktreeId}`;
            if (hydratedKeys.has(key) || loadingKeys.has(key)) {
              return null;
            }
            loadingKeys.add(key);
            markedKeys.add(key);
            if (revisionedChatStateSupported()) {
              const revisioned = await get().hydrateChatScopeRevisioned(
                wt.projectId,
                wt.worktreeId,
                { speculative: forBadges },
              );
              if (revisioned !== 'unavailable') {
                if (
                  forBadges &&
                  revisioned === 'installed' &&
                  speculativeHydrationKeys.has(key) &&
                  get().worktreeChats[key]?.tabs.length === 0
                ) {
                  emptyBadgeReads.set(key, false);
                } else if (revisioned === 'installed') {
                  await finishRevisionedHydration(
                    get,
                    set,
                    wt.projectId,
                    wt.worktreeId,
                    getApprovalRequestsFor(wt),
                  );
                }
                markedKeys.delete(key);
                loadingKeys.delete(key);
                return null;
              }
            }
            try {
              const activeApprovalRequestsPromise = getApprovalRequestsFor(wt);
              const [file, active, queueSnapshots] = await Promise.all([
                chatBackendFor(wt).chat.loadTabs({
                  projectId: wt.projectId,
                  worktreeId: wt.worktreeId,
                  ...(isSentinelWriteAllowed(wt.projectId, wt.worktreeId)
                    ? { establishRendererMergeBase: true }
                    : {}),
                }),
                chatBackendFor(wt).chat.activeSessions({
                  projectId: wt.projectId,
                  worktreeId: wt.worktreeId,
                }),
                chatBackendFor(wt).chat.getChatQueueSnapshot
                  ? chatBackendFor(wt).chat.getChatQueueSnapshot({
                      projectId: wt.projectId,
                      worktreeId: wt.worktreeId,
                    })
                  : Promise.resolve<ChatQueueUpdatedEvent[]>([]),
              ]);
              const activeApprovalRequests =
                await activeApprovalRequestsPromise;
              const queuedByChatId = new Map(
                queueSnapshots.map((snapshot) => [
                  snapshot.chatId,
                  hostQueueViewsToQueuedMessages(snapshot.queue),
                ]),
              );
              queuedByWorktreeKey.set(key, queuedByChatId);
              waitingSnapshotsByWorktreeKey.set(key, queueSnapshots);
              const {
                model: wtDefaultModel,
                providerType: wtConfiguredDefaultProviderType,
                thinkingLevel: wtDefaultThinking,
                modelConfig: wtDefaultModelConfig,
              } = resolveTabDefaults(wt.projectId, modelDefaults);
              const wtRawDefaultPluginSelections = getDefaultPlugins(
                wt.projectId,
                wt.worktreeId,
                get().worktreeDefaultPlugins,
              );
              const wtDefaultProviderType = wtDefaultModel
                ? (getProviderForModel(wtDefaultModel) ??
                  wtConfiguredDefaultProviderType)
                : wtConfiguredDefaultProviderType;
              const wtDefaultPluginSelections =
                sanitizePluginSelectionsWithCachedSupport(
                  wtRawDefaultPluginSelections,
                  wtDefaultProviderType,
                );
              const chatState = fromPersistedTabs(
                file,
                wtDefaultPluginSelections,
                wtDefaultModel,
                wtDefaultThinking,
                resolveDefaultChatInterfaceMode(wt.projectId, modelDefaults),
                wtDefaultModelConfig,
                resolveDeferredToolsAllowedDefault(
                  wt.projectId,
                  wt.worktreeId,
                  get().deferredToolsDefaults,
                ),
                resolveBillingSeed(modelDefaults, wt.projectId),
                wtDefaultProviderType,
                true,
                newChatPluginDefaultsStamp(wt.projectId),
              );
              const pendingQuestions = hydratePendingQuestionsFromFile(
                file,
                wt.projectId,
                wt.worktreeId,
                chatState,
              );
              const persistedPendingApprovals = hydratePendingApprovalsFromFile(
                file,
                wt.projectId,
                wt.worktreeId,
                chatState,
              );
              const liveApprovalState = activeApprovalRequests
                ? reconcileLivePendingApprovals(
                    persistedPendingApprovals,
                    activeApprovalRequests,
                    wt.projectId,
                    wt.worktreeId,
                    chatState,
                  )
                : {
                    pendingApprovals: persistedPendingApprovals,
                    removedStaleApprovals: false,
                  };
              const pendingApprovals = liveApprovalState.pendingApprovals;
              const { removedStaleApprovals } = liveApprovalState;
              if (removedStaleApprovals) {
                chatState.tabs = closeTimersForRemovedApprovals(
                  chatState.tabs,
                  persistedPendingApprovals,
                  pendingApprovals,
                );
              }
              const restored = restoreStreamingTabs(
                chatState.tabs,
                active,
                Date.now(),
                {
                  projectId: wt.projectId,
                  worktreeId: wt.worktreeId,
                  pendingQuestions,
                  pendingApprovals,
                },
              );
              chatState.tabs = restored.tabs;
              return {
                key,
                chatState,
                pendingQuestions,
                pendingApprovals,
                removedStaleApprovals,
                wasEmpty: file.tabs.length === 0,
                preservedAnyOnRestore: restored.preservedAnyOnRestore,
              };
            } catch (error) {
              reportClientAppError(error, {
                source: 'chat_tabs.hydrate_batch',
              });
              await applyFallbackWorktreeChatState(wt.projectId, wt.worktreeId);
              // eslint-disable-next-line no-console
              console.error(
                `[chatStore] Failed to hydrate chat tabs for ${key}; using fallback tab`,
                error,
              );
              return null;
            }
          },
        );

      const results: HydratedWorktreeTabsResult[] = rawResults.filter(
        (result): result is HydratedWorktreeTabsResult => result !== null,
      );
      const mergedResults = results.map((result) => {
        const merged = mergeHydratedWorktreeChatState(
          result.chatState,
          get().worktreeChats[result.key],
          result.wasEmpty,
        );
        const queuedByChatId = queuedByWorktreeKey.get(result.key);
        if (queuedByChatId) {
          merged.chatState.tabs = attachHostQueueMirror(
            merged.chatState.tabs,
            queuedByChatId,
          );
        }
        const waitingSnapshots = waitingSnapshotsByWorktreeKey.get(result.key);
        if (waitingSnapshots) {
          merged.chatState.tabs = attachHostQueueSummariesFromQueueSnapshots(
            merged.chatState.tabs,
            waitingSnapshots,
          );
        }
        hydratedKeys.add(result.key);
        recordWorktreeChatTouch(result.key);
        return {
          ...result,
          chatState: merged.chatState,
          mergedCurrentState: merged.mergedCurrentState,
        };
      });

      set((state) => {
        const nextChats = { ...state.worktreeChats };
        const unread = new Set(state.unreadWorktreeKeys);
        const visibleKey = getVisibleWorktreeKey(activeChatSelection(state));

        const nextPendingQuestions = { ...state.pendingQuestions };
        const nextPendingApprovals = { ...state.pendingApprovals };
        for (const {
          key,
          chatState,
          pendingQuestions,
          pendingApprovals,
        } of mergedResults) {
          const parsedKey = splitWorktreeKey(key);
          const effectivePendingQuestions = {
            ...nextPendingQuestions,
            ...pendingQuestions,
          };
          const {
            chatState: chatStateWithQuestionAttention,
            hasUnreadPendingQuestion,
          } = derivePendingQuestionUnreadState(
            chatState,
            effectivePendingQuestions,
            parsedKey.projectId,
            parsedKey.worktreeId,
            key === visibleKey ? chatState.activeTabId : undefined,
          );
          nextChats[key] = chatStateWithQuestionAttention;
          Object.assign(nextPendingQuestions, pendingQuestions);
          Object.assign(nextPendingApprovals, pendingApprovals);
          const effective = nextChats[key];
          const activeTab = effective.tabs.find(
            (t) => t.id === effective.activeTabId,
          );
          const activeTabNeedsAttention =
            key !== visibleKey &&
            activeTab !== undefined &&
            activeTab.attentionDismissedAt === undefined &&
            (activeTab.pendingPlanExit !== undefined ||
              hasPendingTrackedPlanReview(activeTab));
          if (
            activeTabNeedsAttention ||
            hasUnreadPendingQuestion ||
            (key !== visibleKey &&
              effective.tabs.some((t) => t.unread === true))
          ) {
            unread.add(key);
          }
        }

        let nextPersistedBadges = state.persistedWorktreeBadges;
        for (const { key } of mergedResults) {
          if (nextPersistedBadges[key] !== undefined) {
            if (nextPersistedBadges === state.persistedWorktreeBadges) {
              nextPersistedBadges = { ...nextPersistedBadges };
            }
            delete nextPersistedBadges[key];
          }
        }

        return {
          worktreeChats: nextChats,
          pendingQuestions: nextPendingQuestions,
          pendingApprovals: nextPendingApprovals,
          unreadWorktreeKeys: unread,
          persistedWorktreeBadges: nextPersistedBadges,
        };
      });

      for (const { key, chatState, wasEmpty } of mergedResults) {
        const slashIdx = key.indexOf('/');
        const projectId = key.slice(0, slashIdx);
        const worktreeId = key.slice(slashIdx + 1);
        useActivityStore
          .getState()
          .reconstructFromMessages(projectId, worktreeId, chatState.tabs);

        void get().loadArchivedChats(projectId, worktreeId);

        if (wasEmpty && chatState.tabs.length === 1) {
          const initialTab = chatState.tabs[0];
          const currentWc = get().worktreeChats[key];
          if (currentWc?.tabs.some((t) => t.id === initialTab.id)) {
            await applyResolvedApprovalModeForNewTab(
              { projectId, worktreeId },
              initialTab.id,
              set,
              get,
            );
            scheduleEmptyTabPluginSelectionSanitization({
              projectId,
              worktreeId,
              chatId: initialTab.id,
              providerType: resolveDiscoveryProviderType(initialTab),
            });
            requestTabDiscovery({
              projectId,
              worktreeId,
              chatId: initialTab.id,
              pluginSelections: initialTab.pluginSelections,
              providerType: resolveDiscoveryProviderType(initialTab),
            });
          }
        }
      }

      const hasAnyStreaming = results.some(({ chatState }) =>
        chatState.tabs.some((t) => t.status === 'streaming'),
      );
      const hasAnyPreservedOnRestore = results.some(
        ({ preservedAnyOnRestore }) => preservedAnyOnRestore,
      );
      if (hasAnyStreaming || hasAnyPreservedOnRestore) {
        scheduleStreamingVerification();
      }
    } finally {
      for (const key of markedKeys) {
        loadingKeys.delete(key);
      }
      scheduleIdleChatUnload();
    }
    await waitForRequested();
  },

  unloadIdleWorktreeChats: async (now = Date.now()): Promise<void> => {
    const candidates = getIdleWorktreeChatCandidates(get(), now);
    if (candidates.length === 0) {
      scheduleIdleChatUnload();
      return;
    }

    const checkedCandidates = await mapWithConcurrency(
      candidates,
      CHAT_HYDRATION_CONCURRENCY,
      async (candidate) => canUnloadIdleWorktreeChat(candidate, now),
    );
    const unloadable = checkedCandidates.filter(
      (candidate): candidate is IdleWorktreeChatCandidate => candidate !== null,
    );
    if (unloadable.length === 0) {
      scheduleIdleChatUnload();
      return;
    }

    const unloadedCandidates: IdleWorktreeChatCandidate[] = [];
    set((state) => {
      let changed = false;
      const nextChats = { ...state.worktreeChats };

      for (const candidate of unloadable) {
        const current = state.worktreeChats[candidate.key];
        if (
          current !== candidate.chatState ||
          loadingKeys.has(candidate.key) ||
          blockedPersistenceKeys.has(candidate.key) ||
          shouldKeepWorktreeChatHydrated(state, candidate.key, current)
        ) {
          continue;
        }

        if (hasPrivateChatWork(candidate.projectId, candidate.worktreeId)) {
          recordWorktreeChatTouch(candidate.key, now);
          continue;
        }
        delete nextChats[candidate.key];
        hydratedKeys.delete(candidate.key);
        hydrationLastTouchedAt.delete(candidate.key);
        unloadedCandidates.push(candidate);
        changed = true;
      }

      return changed ? { worktreeChats: nextChats } : state;
    });

    for (const candidate of unloadedCandidates) {
      get().releaseChatScopeRevisioned(
        candidate.projectId,
        candidate.worktreeId,
      );
    }

    scheduleIdleChatUnload();
  },

  createTab: (target): void => {
    const sel = target ?? get().selectedWorktree;
    if (!sel) return;
    if (isPairedComputerId(sel.projectId)) return;
    appendNewTab(sel, set, get);
  },

  createTabWithId: (id: string): void => {
    const sel = get().selectedWorktree;
    if (!sel) return;
    appendNewTab({ ...sel, newChatPress: true }, set, get, id);
  },

  ensureWorktreeHasChatTab: async (target, options): Promise<void> => {
    if (isCloudTaskDeleted(target)) return;
    if (isPairedComputerId(target.projectId)) {
      return;
    }
    if (isWorktreeTabForkPending(target.projectId, target.worktreeId)) {
      return;
    }
    const key = worktreeKey(target);
    const stateBeforeEnsure = get();
    const needsStarterTab = !stateBeforeEnsure.worktreeChats[key]?.tabs.some(
      (tab) => tab.kind !== 'file',
    );
    if (
      needsStarterTab &&
      options?.eager !== true &&
      stateBeforeEnsure.worktreeChats[key] !== undefined &&
      deferStarterChat(target)
    )
      return;
    const closes = needsStarterTab ? newChatClosesSettled(key) : undefined;
    if (closes) {
      await closes;
      await waitForChatScopeLive(target.projectId, target.worktreeId);
      const tabs = get().worktreeChats[key]?.tabs;
      if (!tabs || tabs.some((tab) => tab.kind !== 'file')) return;
    }
    const starterApprovalModeProvisional =
      needsStarterTab &&
      options?.approvalMode !== undefined &&
      options.approvalModeProvisional === true;
    const starterApprovalMode = needsStarterTab
      ? (options?.approvalMode ??
        (await stateBeforeEnsure.fetchApprovalDefault(
          target.projectId,
          target.worktreeId,
          { forceFresh: true },
        )))
      : undefined;
    if (
      needsStarterTab &&
      get().worktreeChats[key]?.tabs.some((tab) => tab.kind !== 'file')
    ) {
      return;
    }
    const createdTabRef: { current: ChatTab | null } = { current: null };
    const ensuredTabRef: { current: ChatTab | null } = { current: null };
    const preservedActiveTabIdRef: { current: string | null } = {
      current: null,
    };

    set((state) => {
      const current = state.worktreeChats[key];
      const activeTab = current?.tabs.find(
        (tab) => tab.id === current.activeTabId,
      );
      if (activeTab && activeTab.kind !== 'file') {
        ensuredTabRef.current = activeTab;
        return state;
      }

      const existingChatTab = current?.tabs.find((tab) => tab.kind !== 'file');
      if (current && existingChatTab) {
        ensuredTabRef.current = existingChatTab;
        if (options?.preserveActiveTab) {
          return state;
        }
        const updated: WorktreeChatState = {
          ...current,
          activeTabId: existingChatTab.id,
          lastActiveEditableChatId: existingChatTab.id,
          ...(resolveTabProviderType(existingChatTab)
            ? {
                lastActiveChatProvider: resolveTabProviderType(existingChatTab),
              }
            : {}),
        };
        return {
          worktreeChats: { ...state.worktreeChats, [key]: updated },
        };
      }

      const {
        model: defaultModel,
        thinkingLevel: defaultThinking,
        modelConfig: defaultModelConfig,
      } = resolveTabDefaults(target.projectId, state.modelDefaults);
      const fallback = emptyWorktreeChat({
        pluginSelections: withRequiredPluginSelectionsForTarget(
          target.projectId,
          target.worktreeId,
          getDefaultPlugins(
            target.projectId,
            target.worktreeId,
            state.worktreeDefaultPlugins,
          ),
        ),
        model: defaultModel,
        thinkingLevel: defaultThinking,
        defaultChatInterfaceMode: resolveDefaultChatInterfaceMode(
          target.projectId,
          state.modelDefaults,
        ),
        modelConfig: defaultModelConfig,
        deferredToolsAllowed: resolveDeferredToolsAllowedDefault(
          target.projectId,
          target.worktreeId,
          state.deferredToolsDefaults,
        ),
        billingSeed: resolveBillingSeed(state.modelDefaults, target.projectId),
        ...newChatPluginDefaultsStamp(target.projectId),
      });
      const unresolvedFallbackTab = fallback.tabs[0] ?? null;
      const fallbackTab = unresolvedFallbackTab
        ? {
            ...unresolvedFallbackTab,
            ...(options?.eager &&
            !isScopeRevisionedLive(get(), target.projectId, target.worktreeId)
              ? { pendingInitialCreation: true }
              : {}),
            ...(starterApprovalMode
              ? { approvalMode: starterApprovalMode }
              : {}),
            ...(starterApprovalModeProvisional
              ? { approvalModeProvisional: true as const }
              : {}),
          }
        : null;
      if (fallbackTab) {
        fallback.tabs = [fallbackTab];
      }
      createdTabRef.current = fallbackTab;
      ensuredTabRef.current = fallbackTab;
      const updated: WorktreeChatState =
        current && current.tabs.length > 0
          ? {
              ...current,
              tabs: relabelFileTabs([...current.tabs, ...fallback.tabs]),
              activeTabId: options?.preserveActiveTab
                ? current.activeTabId
                : fallback.activeTabId,
              lastActiveEditableChatId: fallback.activeTabId,
              ...(fallback.lastActiveChatProvider
                ? {
                    lastActiveChatProvider: fallback.lastActiveChatProvider,
                  }
                : {}),
            }
          : fallback;
      if (options?.preserveActiveTab && current?.activeTabId) {
        preservedActiveTabIdRef.current = current.activeTabId;
      }
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });

    const createdTab = createdTabRef.current;
    if (createdTab?.pendingInitialCreation)
      keepStarterWithText(target, createdTab.id);
    if (createdTab) {
      scheduleEmptyTabPluginSelectionSanitization({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: createdTab.id,
        providerType: resolveDiscoveryProviderType(createdTab),
      });
    }

    const createdTabApprovalModePromise = createdTab
      ? applyResolvedApprovalModeForNewTab(target, createdTab.id, set, get)
      : Promise.resolve(undefined);

    const ensuredTab = ensuredTabRef.current;
    if (
      !ensuredTab ||
      !isScopeRevisionedLive(get(), target.projectId, target.worktreeId)
    ) {
      await createdTabApprovalModePromise;
      return;
    }

    if (!createdTab) {
      const pendingCreation = pendingTabCreation(
        target.projectId,
        target.worktreeId,
        ensuredTab.id,
      );
      if (pendingCreation) {
        await pendingCreation;
        return;
      }
      if (
        options?.preserveActiveTab &&
        !ensuredTab.pendingInitialCreation &&
        get().chatStateSync[key]?.phase === 'live' &&
        isCanonicalActiveTab(key, ensuredTab.id)
      ) {
        return;
      }
    }

    let creationRevision: number | undefined;
    let existingChatId: string | undefined;
    const isStarter = (tab: ChatTab): boolean =>
      tab.kind !== 'file' &&
      tab.messages.length === 0 &&
      (createdTab?.id === tab.id || tab.pendingInitialCreation === true);
    const discardStarter = (replacementId: string): void => {
      set((state) => {
        const current = state.worktreeChats[key];
        if (!current?.tabs.some((tab) => tab.id === ensuredTab.id)) {
          return state;
        }
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...current,
              tabs: relabelFileTabs(
                current.tabs.filter((tab) => tab.id !== ensuredTab.id),
              ),
              ...(current.activeTabId === ensuredTab.id
                ? { activeTabId: replacementId }
                : {}),
              ...(current.lastActiveEditableChatId === ensuredTab.id
                ? { lastActiveEditableChatId: replacementId }
                : {}),
            },
          },
        };
      });
    };
    const creation = (async (): Promise<ChatCommandDisposition> => {
      const createdTabApprovalMode = await createdTabApprovalModePromise;
      await pendingProvisionalApprovalMode(target, ensuredTab.id);
      const earlierCloses = newChatClosesSettled(key);
      await earlierCloses;
      const provisional =
        !isWebCoreScope(target.projectId) &&
        (createdTab !== null || ensuredTab.pendingInitialCreation === true);
      if (provisional && (!createdTab || earlierCloses))
        await refreshCreationMode(target, ensuredTab.id, set, get);
      const latestTab = get().worktreeChats[key]?.tabs.find(
        (tab) => tab.id === ensuredTab.id,
      );
      if (!latestTab || latestTab.kind === 'file') {
        return 'transport_failed' as const;
      }
      const providerType = resolveTabProviderType(latestTab);
      const command = {
        type: 'chat.create_tab',
        tabId: latestTab.id,
        title: latestTab.title,
        ...(isStarter(latestTab) && !hasUnsavedChatCopy(latestTab.id)
          ? { starter: true }
          : {}),
        ...(providerType ? { providerType } : {}),
        ...(latestTab.model ? { model: latestTab.model } : {}),
        ...(latestTab.defaultStampModel &&
        (isBotProjectId(target.projectId) ||
          (usesStampedChatDefault(latestTab) &&
            antigravityDefaultScope(target.projectId, get().modelDefaults)))
          ? { defaultStampModel: latestTab.defaultStampModel }
          : {}),
        ...(latestTab.modelConfig
          ? { modelConfig: latestTab.modelConfig }
          : {}),
        ...(latestTab.planMode ? { planMode: true } : {}),
        ...(latestTab.proposalMode
          ? { proposalMode: latestTab.proposalMode }
          : {}),
        ...(latestTab.pluginSelections
          ? { pluginSelections: latestTab.pluginSelections }
          : {}),
        ...(typeof latestTab.deferredToolsAllowed === 'boolean'
          ? { deferredToolsAllowed: latestTab.deferredToolsAllowed }
          : {}),
        ...(latestTab.interfaceMode
          ? { interfaceMode: latestTab.interfaceMode }
          : {}),
        ...(latestTab.selectedRepoId
          ? { selectedRepoId: latestTab.selectedRepoId }
          : {}),
        ...((latestTab.approvalMode ?? createdTabApprovalMode)
          ? { approvalMode: latestTab.approvalMode ?? createdTabApprovalMode }
          : {}),
        ...(latestTab.aiCreditsRouting
          ? { aiCreditsRouting: latestTab.aiCreditsRouting }
          : {}),
        ...(typeof latestTab.subscriptionBillingOverride === 'boolean'
          ? {
              subscriptionBillingOverride:
                latestTab.subscriptionBillingOverride,
            }
          : {}),
      } as const;
      let notFound = false;
      let alreadySaved = false;
      const dispatchCreation = (
        mode?: ApprovalMode,
      ): Promise<ChatCommandDisposition> =>
        get().dispatchChatCommand(
          target,
          mode ? { ...command, approvalMode: mode } : command,
          {
            onResult: (result): void => {
              notFound = result.outcome === 'not_found';
              alreadySaved =
                result.outcome === 'already_applied' &&
                result.entityId === latestTab.id;
              creationRevision = result.revision;
              existingChatId =
                result.entityId !== undefined &&
                result.entityId !== latestTab.id
                  ? result.entityId
                  : undefined;
            },
          },
        );
      let disposition = await dispatchCreation();
      if (
        (disposition === 'transport_failed' ||
          (disposition === 'conflict' && !notFound)) &&
        (await waitForChatScopeLive(target.projectId, target.worktreeId))
      ) {
        await newChatClosesSettled(key);
        if (provisional)
          await refreshCreationMode(target, ensuredTab.id, set, get);
        const retryTab = get().worktreeChats[key]?.tabs.find(
          (tab) => tab.id === ensuredTab.id,
        );
        if (!retryTab || retryTab.kind === 'file')
          return 'transport_failed' as const;
        disposition = await dispatchCreation(
          provisional ? retryTab.approvalMode : undefined,
        );
      }
      if (disposition === 'accepted' && existingChatId !== undefined) {
        const listed = get().worktreeChats[key]?.tabs.some(
          (tab) => tab.id === existingChatId,
        );
        discardStarter(existingChatId);
        if (!listed)
          refreshChatScopeRevisioned(target.projectId, target.worktreeId);
        return 'rejected' as const;
      }
      const patchStarter = (fields: Partial<ChatTab>): void =>
        set((state) => {
          const scope = state.worktreeChats[key];
          if (!scope) return state;
          const tabs = scope.tabs.map((tab): ChatTab =>
            tab.id === ensuredTab.id ? { ...tab, ...fields } : tab,
          );
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: { ...scope, tabs },
            },
          };
        });
      const shown = get().worktreeChats[key]?.tabs.find(
        (tab) => tab.id === ensuredTab.id,
      )?.approvalMode;
      if (
        disposition === 'transport_failed' &&
        provisional &&
        shown &&
        command.approvalMode &&
        isNarrowerApprovalMode(shown, command.approvalMode)
      )
        patchStarter({ pendingInitialCreation: true });
      if (
        disposition === 'accepted' &&
        alreadySaved &&
        provisional &&
        shown &&
        shown !== 'full-access'
      ) {
        recordPendingFirstChatPick(target, ensuredTab.id, 'ask', get());
        patchStarter({ approvalMode: 'ask' });
        try {
          await chatBackendFor(target).approvals.setMode({
            ...target,
            chatId: ensuredTab.id,
            mode: 'ask',
          });
        } catch (error: unknown) {
          reportClientAppError(error, {
            source: 'chat_tabs.restrict_saved_starter',
          });
          patchStarter({ pendingInitialCreation: true });
          return 'transport_failed' as const;
        }
        confirmFirstChatMode(key, ensuredTab.id, 'ask');
      }
      if (disposition === 'accepted') {
        patchStarter({ pendingInitialCreation: undefined });
        get().dismissChatStateNotice(
          target.projectId,
          target.worktreeId,
          ensuredTab.id,
          'command_succeeded',
        );
        const preservedActiveTabId = preservedActiveTabIdRef.current;
        if (preservedActiveTabId) {
          await get().dispatchChatCommand(target, {
            type: 'chat.activate_tab',
            tabId: preservedActiveTabId,
          });
        }
      }
      return disposition;
    })();
    if (createdTab || ensuredTab.pendingInitialCreation) {
      registerPendingTabCreation(
        target.projectId,
        target.worktreeId,
        ensuredTab.id,
        creation,
        () => creationRevision,
      );
    }
    await creation;
  },

  forkTab: (
    sourceTabId: string,
    target?: ChatActionTarget,
    options?: {
      forkAfterUserMessageId?: string;
      includeActiveTurn?: boolean;
      sourceSdkSessionId?: string;
      syncWarning?: string;
      activate?: false;
    },
  ): void => {
    const sel = target ?? get().selectedWorktree;
    if (!sel) return;

    const key = worktreeKey(sel);
    const wc = get().worktreeChats[key];
    if (!wc) return;

    const sourceIndex = wc.tabs.findIndex((t) => t.id === sourceTabId);
    if (sourceIndex < 0) return;

    const source = wc.tabs[sourceIndex];
    if (source.kind === 'file') return;
    const explicitActiveSessionFork =
      options?.includeActiveTurn === true &&
      Boolean(options.sourceSdkSessionId ?? source.sdkSessionId);
    if (source.messages.length === 0 && !explicitActiveSessionFork) return;
    const sourceProviderType = resolveTabProviderType(source);
    const sourceExecutionHarness = resolveTabExecutionHarness(source);

    const selection = selectMessagesForForkOrBranch(source, options);
    if (!selection) return;
    const { messagesToClone, truncated, activeSnapshot } = selection;
    const forkAnchorMessageId =
      messagesToClone.length > 0
        ? messagesToClone[messagesToClone.length - 1].id
        : undefined;

    const shouldSettleForkSnapshot =
      activeSnapshot || explicitActiveSessionFork;
    const clonedTranscript = cloneChatTabTranscript(source, messagesToClone);
    const clonedMessages: ChatMessage[] = shouldSettleForkSnapshot
      ? settleForkSnapshotMessages(clonedTranscript.messages)
      : clonedTranscript.messages;
    if (options?.syncWarning) {
      const timestamp = Date.now();
      clonedMessages.push({
        id: nextMsgId(),
        role: 'system',
        timestamp,
        blocks: [
          {
            type: 'claude_terminal_sync_warning',
            timestamp,
            message: options.syncWarning,
          },
        ],
      });
    }
    const {
      agentArtifactCarryByTurn: clonedArtifactCarry,
      discovery: clonedDiscovery,
      pluginSelections: clonedPluginSelections,
      usage: clonedUsage,
      agentUsage: clonedAgentUsage,
      turnDiffs: clonedTurnDiffs,
    } = clonedTranscript;

    const forkedTitle = createForkTabTitle(source);

    const sourceSdkSessionId =
      options?.sourceSdkSessionId ?? source.sdkSessionId;
    const forkRequiresResumePoint =
      sourceExecutionHarness === 'claude' && sourceSdkSessionId !== undefined;
    const forkResumePoint = forkRequiresResumePoint
      ? resolveClaudeForkResumePoint(messagesToClone, forkAnchorMessageId)
      : undefined;
    const carriedSdkSessionId =
      sourceExecutionHarness === 'claude' &&
      (!forkRequiresResumePoint || forkResumePoint !== undefined)
        ? sourceSdkSessionId
        : undefined;
    const startsWithoutModelContext =
      (forkRequiresResumePoint && !carriedSdkSessionId) ||
      (sourceExecutionHarness === 'claude' &&
        sourceSdkSessionId === undefined &&
        (truncated || source.forkedFrom?.modelContext === 'fresh'));

    const forked: ChatTab = {
      id: nextTabId(),
      title: forkedTitle,
      messages: clonedMessages,
      status: 'idle',
      error: null,
      createdAt: new Date().toISOString(),
      datedHere: true,
      newChatStartedWatcherPending: true,
      queuedMessages: [],
      forkedFrom: {
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId: sourceTabId,
        ...(forkAnchorMessageId ? { atMessageId: forkAnchorMessageId } : {}),
        ...(forkRequiresResumePoint && carriedSdkSessionId
          ? { resumePointRequired: true }
          : {}),
        ...(sourceExecutionHarness === 'opencode'
          ? { modelContext: 'visible-transcript' }
          : startsWithoutModelContext
            ? { modelContext: 'fresh' }
            : {}),
      },
      planMode: source.planMode,
      proposalMode: source.proposalMode,
      thinkingLevel: source.thinkingLevel,
      modelConfig: source.modelConfig,
      fastModeExplicit: source.fastModeExplicit,
      ...(sourceExecutionHarness === 'codex'
        ? { codexFastModeEnabled: Boolean(source.codexFastModeEnabled) }
        : {}),
      ...retainedCodexSpeedFields(source.retainedCodexSpeed),
      ...(source.model ? { model: source.model } : {}),
      ...(sourceProviderType ? { providerType: sourceProviderType } : {}),
      ...(source.executionHarness
        ? { executionHarness: source.executionHarness }
        : {}),
      ...(carriedSdkSessionId ? { sdkSessionId: carriedSdkSessionId } : {}),
      ...(carriedSdkSessionId && source.globalInstructionsSnapshot !== undefined
        ? { globalInstructionsSnapshot: source.globalInstructionsSnapshot }
        : {}),
      ...(carriedSdkSessionId ? { claudeForkSessionOnNextSend: true } : {}),
      ...(clonedPluginSelections
        ? { pluginSelections: clonedPluginSelections }
        : {}),
      ...inheritedPluginDefaultsCarry(source),
      ...(sourceExecutionHarness !== 'opencode' &&
      !truncated &&
      source.pendingSystemInstructions?.length
        ? {
            pendingSystemInstructions: structuredClone(
              source.pendingSystemInstructions,
            ),
          }
        : {}),
      ...(clonedDiscovery ? { discovery: clonedDiscovery } : {}),
      ...(clonedUsage ? { usage: clonedUsage } : {}),
      ...(clonedAgentUsage ? { agentUsage: clonedAgentUsage } : {}),
      ...(clonedTurnDiffs ? { turnDiffs: clonedTurnDiffs } : {}),
      ...(clonedArtifactCarry
        ? { agentArtifactCarryByTurn: clonedArtifactCarry }
        : {}),
      ...(source.selectedRepoId
        ? { selectedRepoId: source.selectedRepoId }
        : {}),
      ...(source.pinned === true ? { pinned: true } : {}),
      ...(source.approvalMode ? { approvalMode: source.approvalMode } : {}),
      ...(source.sessionApprovalRules?.length
        ? { sessionApprovalRules: structuredClone(source.sessionApprovalRules) }
        : {}),
    };

    if (sourceExecutionHarness === 'opencode')
      prepareOpenCodeVisibleFork(forked);
    set((state) => {
      const currentWc = state.worktreeChats[key];
      if (!currentWc) return state;
      const insertAt =
        currentWc.tabs.findIndex((t) => t.id === sourceTabId) + 1;
      const nextTabs = [...currentWc.tabs];
      nextTabs.splice(insertAt > 0 ? insertAt : nextTabs.length, 0, forked);
      const updated: WorktreeChatState = {
        ...currentWc,
        tabs: nextTabs,
        ...(options?.activate === false
          ? {}
          : {
              activeTabId: forked.id,
              lastActiveEditableChatId: forked.id,
              ...(sourceProviderType
                ? { lastActiveChatProvider: sourceProviderType }
                : {}),
            }),
      };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });

    const canonicalForkPromise = isScopeRevisionedLive(
      get(),
      sel.projectId,
      sel.worktreeId,
    )
      ? get().dispatchChatCommand(
          { projectId: sel.projectId, worktreeId: sel.worktreeId },
          {
            type: 'chat.fork_tab',
            sourceTabId,
            targetTabId: forked.id,
            ...(forkAnchorMessageId
              ? { atMessageId: forkAnchorMessageId }
              : {}),
            ...(carriedSdkSessionId
              ? { sourceSdkSessionId: carriedSdkSessionId }
              : {}),
            ...(options?.syncWarning
              ? { syncWarning: options.syncWarning }
              : {}),
            ...(options?.activate === false ? { activate: false } : {}),
          },
          {
            failureNotice: { title: CHAT_FORK_FAILED_TITLE, scope: 'worktree' },
          },
        )
      : null;

    if (clonedPluginSelections) {
      requestTabDiscovery({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId: forked.id,
        pluginSelections: clonedPluginSelections,
        providerType: resolveDiscoveryProviderType(forked),
      });
    }

    const sourceThreadId = options?.sourceSdkSessionId ?? source.sdkSessionId;
    if (sourceExecutionHarness === 'codex' && sourceThreadId && !truncated) {
      const forkedTabId = forked.id;
      const forkBaselineUserMessageIds = new Set(
        clonedMessages
          .filter((message) => message.role === 'user')
          .map((message) => message.id),
      );
      const target = { projectId: sel.projectId, worktreeId: sel.worktreeId };
      const repoId = source.selectedRepoId;
      void (async (): Promise<void> => {
        try {
          const { forkedThreadId } = await chatBackendFor(
            target,
          ).chat.forkCodexThread({
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: forkedTabId,
            ...(repoId ? { selectedRepoId: repoId } : {}),
            sourceThreadId,
            sourceProjectId: sel.projectId,
            sourceWorktreeId: sel.worktreeId,
            sourceChatId: sourceTabId,
            ...(clonedPluginSelections
              ? { pluginSelections: clonedPluginSelections }
              : {}),
            modelConfig: codexSpeedFields(tabRequestedCodexSpeed(source)),
            codexFastModeEnabled: source.codexFastModeEnabled,
          });
          if (canonicalForkPromise) {
            const forkDisposition = await canonicalForkPromise;
            if (forkDisposition !== 'accepted') {
              throw new Error('Failed to persist the forked chat tab');
            }
          }
          let shouldPersistForkedThreadId = false;
          set((state) => {
            const currentWc = state.worktreeChats[worktreeKey(target)];
            if (!currentWc) return state;
            const currentForkedTab = currentWc.tabs.find(
              (tab) => tab.id === forkedTabId,
            );
            if (!currentForkedTab) return state;
            const shouldBackfillForkedThreadId =
              !currentForkedTab.sdkSessionId &&
              currentForkedTab.status === 'idle' &&
              currentForkedTab.queuedMessages.length === 0 &&
              !currentForkedTab.messages.some(
                (message) =>
                  message.role === 'user' &&
                  !forkBaselineUserMessageIds.has(message.id),
              );
            if (!shouldBackfillForkedThreadId) {
              return state;
            }
            shouldPersistForkedThreadId = true;
            const updatedTabs = currentWc.tabs.map((t) =>
              t.id === forkedTabId ? { ...t, sdkSessionId: forkedThreadId } : t,
            );
            const updated: WorktreeChatState = {
              ...currentWc,
              tabs: updatedTabs,
            };
            return {
              worktreeChats: {
                ...state.worktreeChats,
                [worktreeKey(target)]: updated,
              },
            };
          });
          if (
            shouldPersistForkedThreadId &&
            isScopeRevisionedLive(get(), target.projectId, target.worktreeId)
          ) {
            let disposition = await get().dispatchChatCommand(target, {
              type: 'chat.patch_tab_settings',
              tabId: forkedTabId,
              patch: { sdkSessionId: forkedThreadId },
            });
            if (
              (disposition === 'transport_failed' ||
                disposition === 'conflict') &&
              (await waitForChatScopeLive(target.projectId, target.worktreeId))
            ) {
              disposition = await get().dispatchChatCommand(target, {
                type: 'chat.patch_tab_settings',
                tabId: forkedTabId,
                patch: { sdkSessionId: forkedThreadId },
              });
            }
            if (disposition === 'accepted') {
              get().dismissChatStateNotice(
                target.projectId,
                target.worktreeId,
                forkedTabId,
                'command_succeeded',
              );
            }
            if (disposition !== 'accepted') {
              throw new Error('Failed to persist the forked Codex thread');
            }
          }
        } catch (error: unknown) {
          reportClientAppError(error, {
            source: 'chat_tabs.codex_fork_persist',
          });
          // eslint-disable-next-line no-console
          console.warn(
            '[chat-fork] Codex thread/fork failed; forked tab will restore copied history before continuing.',
            error,
          );
        }
      })();
    }
  },

  continueTabOnProvider: async (
    sourceTabId: string,
    targetModel: ChatModel,
    target?: ChatActionTarget,
    billingFramework?: 'subscription' | 'ai-credits',
    isStillWanted?: () => boolean,
    handoffOptions?: HandoffSummaryRunOptions,
  ): Promise<ContinueTabOnProviderResult> => {
    const stale = (): ContinueTabOnProviderResult => ({
      status: 'refused',
      message: 'This model choice is no longer current.',
    });
    if (isStillWanted?.() === false) return stale();
    const sel = target ?? get().selectedWorktree;
    if (!sel) {
      return { status: 'refused', message: 'No chat target is selected.' };
    }

    const key = worktreeKey(sel);

    const preSource = get().worktreeChats[key]?.tabs.find(
      (t) => t.id === sourceTabId,
    );
    const needsPluginSupport =
      preSource !== undefined &&
      preSource.kind !== 'file' &&
      (preSource.pluginSelections?.pluginRefs.length ?? 0) > 0;

    let pluginSupportIndex: PluginProviderSupportIndex | null = null;
    if (needsPluginSupport) {
      const loadGeneration = getPluginProviderSupportLoadGeneration();
      try {
        pluginSupportIndex = await withContinueStepTimeout(
          loadPluginProviderSupportIndex(),
          'Checking plugin compatibility took too long. Try continuing this chat again.',
          PLUGIN_SUPPORT_INDEX_TIMEOUT_MS,
        );
      } catch (error: unknown) {
        invalidatePluginProviderSupportIndexLoad(loadGeneration);
        return {
          status: 'failed',
          message: extractIpcErrorMessage(error),
          recorded:
            toAppError(resolveClientAppError(error))?.recordedBy !== undefined,
        };
      }
      pluginSupportIndex =
        pluginSupportIndex ?? getFreshEnoughPluginProviderSupportIndex();
    }

    const wc = get().worktreeChats[key];
    if (!wc) {
      return {
        status: 'refused',
        message: 'The source chat state is unavailable.',
      };
    }

    const source = wc.tabs.find((t) => t.id === sourceTabId);
    if (!source || source.kind === 'file') {
      return {
        status: 'refused',
        message: 'The source chat no longer exists.',
      };
    }

    const sourceProviderType = resolveTabProviderType(source);
    const targetProviderType = getProviderForModel(targetModel);
    if (!targetProviderType) {
      return {
        status: 'refused',
        message: `Unknown model provider: ${targetModel}`,
      };
    }

    const sourceHasUnansweredQuestion = (): boolean =>
      hasPendingQuestionForChat(
        get().pendingQuestions,
        sel.projectId,
        sel.worktreeId,
        sourceTabId,
      );

    const botPrimaryScope = (): BotPrimaryHandoffScope => ({
      worktreeId: sel.worktreeId,
      botsEnabled: isLabsExperimentEnabled(
        useLabsExperimentsStore.getState().snapshot,
        BOTS_EXPERIMENT_ID,
      ),
    });

    const eligibility = canContinueOnOtherHarness(
      {
        ...source,
        hasUnansweredQuestion: sourceHasUnansweredQuestion(),
      },
      targetProviderType,
      sel.projectId,
      botPrimaryScope(),
    );
    if (!eligibility.ok) {
      return { status: 'refused', message: eligibility.reason };
    }
    if (!sourceProviderType) {
      return { status: 'refused', message: 'The source chat has no provider.' };
    }

    const selection = selectMessagesForForkOrBranch(source);
    if (!selection) {
      return { status: 'refused', message: 'This chat has nothing to carry.' };
    }
    const { messagesToClone } = selection;

    const conversationText = buildHandoffSummaryInput(messagesToClone);
    if (!conversationText.trim()) {
      return {
        status: 'refused',
        message: 'This chat has no conversation text to summarize.',
      };
    }

    const sourceMessageCount = source.messages.length;
    const sourceLastMessageId =
      source.messages.length > 0
        ? source.messages[source.messages.length - 1].id
        : undefined;

    let summary = '';
    try {
      const response = await withContinueStepTimeout(
        chatBackendFor(sel).chat.generateHandoffSummary({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          conversationText,
          kind: 'continue-on-other-harness',
          chatId: sourceTabId,
          ...(handoffOptions?.useDefaultModel === true
            ? { useDefaultModel: true as const }
            : {}),
        }),
        'Preparing the summary took too long. Try continuing this chat again.',
        HANDOFF_SUMMARY_TIMEOUT_MS,
      );
      if (response.modelUnavailable) {
        return {
          status: 'handoff-model-unavailable',
          unavailable: response.modelUnavailable,
        };
      }
      summary = response.summary.trim();
    } catch (error: unknown) {
      return {
        status: 'failed',
        message: extractIpcErrorMessage(error),
        recorded:
          toAppError(resolveClientAppError(error))?.recordedBy !== undefined,
      };
    }
    if (!summary) {
      return {
        status: 'failed',
        message: 'Summary generation returned no content.',
        recorded: false,
      };
    }

    const currentWc = get().worktreeChats[key];
    const currentSource = currentWc?.tabs.find((t) => t.id === sourceTabId);
    if (!currentSource || currentSource.kind === 'file') {
      return {
        status: 'refused',
        message: 'The source chat no longer exists.',
      };
    }
    const recheck = canContinueOnOtherHarness(
      {
        ...currentSource,
        hasUnansweredQuestion: sourceHasUnansweredQuestion(),
      },
      targetProviderType,
      sel.projectId,
      botPrimaryScope(),
    );
    if (!recheck.ok) {
      return { status: 'refused', message: recheck.reason };
    }
    const currentLastMessageId =
      currentSource.messages.length > 0
        ? currentSource.messages[currentSource.messages.length - 1].id
        : undefined;
    const structureChanged =
      currentSource.messages.length !== sourceMessageCount ||
      currentLastMessageId !== sourceLastMessageId;
    const currentSelection = selectMessagesForForkOrBranch(currentSource);
    const contentChanged =
      currentSelection === null ||
      buildHandoffSummaryInput(currentSelection.messagesToClone) !==
        conversationText;
    if (structureChanged || contentChanged || currentSelection === null) {
      return {
        status: 'refused',
        message:
          'This chat changed while the summary was being prepared. Try continuing it again.',
      };
    }

    const clonedTranscript = cloneChatTabTranscript(
      currentSource,
      currentSelection.messagesToClone,
    );
    const clonedMessages = closeOpenTurnTimers(clonedTranscript.messages, {
      closePaused: true,
    });
    const anchorMessageId =
      clonedMessages.length > 0
        ? clonedMessages[clonedMessages.length - 1].id
        : undefined;
    const {
      agentArtifactCarryByTurn: clonedArtifactCarry,
      pluginSelections: clonedPluginSelections,
      agentUsage: clonedAgentUsage,
      turnDiffs: clonedTurnDiffs,
    } = clonedTranscript;

    const carriedPluginRefs = clonedPluginSelections?.pluginRefs ?? [];
    const pluginSupportUnverified =
      pluginSupportIndex === null ||
      carriedPluginRefs.some(
        (ref) =>
          !pluginSupportIndex.has(
            pluginProviderSupportKey(ref.marketplaceId, ref.pluginName),
          ),
      );
    if (pluginSupportUnverified && carriedPluginRefs.length > 0) {
      return {
        status: 'failed',
        message:
          'Could not check which plugins work on the other harness. Try continuing this chat again.',
        recorded: false,
      };
    }
    const targetPluginSelections = sanitizePluginSelectionsForProvider(
      clonedPluginSelections,
      targetProviderType,
      pluginSupportIndex,
    );

    const state = get();
    const targetDefaultSpeed =
      readCodexSpeedRecord(
        state.modelDefaults?.modelConfigDefaultsByProvider?.[
          targetProviderType
        ],
      ) ?? DEFAULT_CODEX_SPEED;
    const nextModelConfig =
      resetPersistentForModelChange(
        currentSource,
        targetModel,
        targetProviderType,
        resolveProviderDefaults(
          sel.projectId,
          state.modelDefaults,
          targetProviderType,
        ).thinkingLevel,
      )?.modelConfig ??
      resolveProviderModelConfig(
        targetProviderType,
        {
          modelConfig: {
            ...currentSource.modelConfig,
            ...codexSpeedFields(targetDefaultSpeed),
          },
        },
        state.modelDefaults?.modelConfigDefaultsByProvider,
      );

    const seededBilling = billingSeedFields(
      billingFramework ??
        resolveBillingSeed(state.modelDefaults, sel.projectId),
    );
    const seededUsage = createSeededTabUsage(
      targetModel,
      isTabAiCreditsRouted({ model: targetModel, ...seededBilling }),
    );

    if (isStillWanted?.() === false) return stale();
    const continued: ChatTab = {
      id: nextTabId(),
      title: createContinuedTabTitle(
        currentSource,
        getProviderLabel(targetProviderType),
      ),
      messages: clonedMessages,
      status: 'idle',
      error: null,
      createdAt: new Date().toISOString(),
      datedHere: true,
      newChatStartedWatcherPending: true,
      queuedMessages: [],
      forkedFrom: {
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId: sourceTabId,
        ...(anchorMessageId ? { atMessageId: anchorMessageId } : {}),
        continuedFromProvider: sourceProviderType,
      },
      planMode: currentSource.planMode,
      proposalMode: currentSource.proposalMode,
      thinkingLevel: nextModelConfig.thinkingLevel,
      modelConfig: nextModelConfig,
      fastModeExplicit: false,
      model: targetModel,
      providerType: targetProviderType,
      ...(targetProviderType === 'claude' || targetProviderType === 'codex'
        ? { executionHarness: targetProviderType }
        : {}),
      pendingSystemInstructions: [
        ...(currentSource.pendingSystemInstructions ?? []),
        {
          id: nextMsgId(),
          text: continuationHandoffText(sourceProviderType, summary),
        },
      ],
      ...(targetProviderType === 'codex'
        ? { codexFastModeEnabled: nextModelConfig.fastMode }
        : {}),
      ...(targetPluginSelections
        ? { pluginSelections: targetPluginSelections }
        : {}),
      ...inheritedPluginDefaultsCarry(currentSource),
      ...(seededUsage ? { usage: seededUsage } : {}),
      ...(clonedAgentUsage ? { agentUsage: clonedAgentUsage } : {}),
      ...(clonedTurnDiffs ? { turnDiffs: clonedTurnDiffs } : {}),
      ...(clonedArtifactCarry
        ? { agentArtifactCarryByTurn: clonedArtifactCarry }
        : {}),
      ...(currentSource.selectedRepoId
        ? { selectedRepoId: currentSource.selectedRepoId }
        : {}),
      deferredToolsAllowed:
        currentSource.deferredToolsAllowed ??
        resolveDeferredToolsAllowedDefault(
          sel.projectId,
          sel.worktreeId,
          state.deferredToolsDefaults,
        ),
      ...seededBilling,
    };

    const continuationMetadata = toPersistedTab(continued);
    continuationMetadata.messages = [];
    let refusalReason: string | undefined;
    const canonicalCreation = await get().dispatchChatCommand(
      sel,
      {
        type: 'chat.fork_tab',
        sourceTabId,
        targetTabId: continued.id,
        ...(anchorMessageId ? { atMessageId: anchorMessageId } : {}),
        cloneMode: 'continuation',
        destinationTab: continuationMetadata,
      },
      {
        callerReportsFailure: true,
        onResult: (result) => {
          if (result.outcome === 'rejected') refusalReason = result.reason;
        },
      },
    );
    if (canonicalCreation !== 'accepted') {
      const message =
        refusalReason ?? 'The continued transcript could not be saved.';
      return canonicalCreation === 'transport_failed'
        ? { status: 'failed', message, recorded: true }
        : { status: 'refused', message };
    }

    set((latest) => {
      const latestWc = latest.worktreeChats[key];
      if (!latestWc) return latest;
      const nextTabs = placeContinuedTab(latestWc.tabs, sourceTabId, continued);
      const sourceStillActive = latestWc.activeTabId === sourceTabId;
      const updated: WorktreeChatState = {
        ...latestWc,
        tabs: nextTabs,
        ...(sourceStillActive
          ? {
              activeTabId: continued.id,
              lastActiveEditableChatId: continued.id,
              lastActiveChatProvider: targetProviderType,
            }
          : {}),
      };
      return {
        worktreeChats: { ...latest.worktreeChats, [key]: updated },
      };
    });

    requestTabDiscovery({
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      chatId: continued.id,
      ...(targetPluginSelections
        ? { pluginSelections: targetPluginSelections }
        : {}),
      providerType: resolveDiscoveryProviderType(continued),
    });

    return { status: 'created', chatId: continued.id };
  },

  branchTab: async (
    sourceTabId: string,
    target?: ChatActionTarget,
    options?: {
      forkAfterUserMessageId?: string;
      cancelled?: () => boolean;
      onCommitted?: () => void;
      background?: true;
      onNeedsPerson?: OnBackgroundTurnNeedsPerson;
      relayedAction?: RelayedActionReference;
    },
  ): Promise<BranchTabResult> => {
    const sel = target ?? get().selectedWorktree;
    if (!sel) {
      return {
        status: 'failed',
        message: 'No source worktree is selected.',
        retryable: false,
      };
    }
    if (isCoworkChatTarget(sel.projectId)) {
      return {
        status: 'failed',
        message: 'Standalone chats cannot be branched into worktrees.',
        retryable: false,
      };
    }

    const key = worktreeKey(sel);
    const wc = get().worktreeChats[key];
    if (!wc) {
      return {
        status: 'failed',
        message: 'The source worktree chat state is unavailable.',
        retryable: true,
      };
    }

    let source = wc.tabs.find((t) => t.id === sourceTabId);
    if (!source) {
      return {
        status: 'failed',
        message: 'The source chat no longer exists.',
        retryable: false,
      };
    }
    if (source.kind === 'file') {
      return {
        status: 'failed',
        message: 'File tabs cannot be branched into worktrees.',
        retryable: false,
      };
    }
    if (source.messages.length === 0) {
      return {
        status: 'failed',
        message: 'Empty chats cannot be branched into worktrees.',
        retryable: false,
      };
    }

    const pendingApprovalTransition = pendingApprovalModeTransitions(
      sel.projectId,
      sel.worktreeId,
      sourceTabId,
    );
    if (pendingApprovalTransition) {
      try {
        await pendingApprovalTransition;
      } catch {}
    }
    source = get().worktreeChats[key]?.tabs.find((t) => t.id === sourceTabId);
    if (!source || source.kind === 'file' || source.messages.length === 0) {
      return {
        status: 'failed',
        message: 'The source chat changed before it could be branched.',
        retryable: true,
      };
    }

    const preparation = await prepareBranchFromWorktree(
      sel.projectId,
      sel.worktreeId,
      options?.onNeedsPerson ? { uncommittedChanges: 'needs-person' } : {},
    );
    if (preparation.status === 'cancelled') {
      return preparation;
    }
    if (preparation.status === 'needs_person') {
      options?.onNeedsPerson?.('uncommitted_changes');
      return {
        status: 'failed',
        message: 'The source worktree has uncommitted changes.',
        retryable: false,
      };
    }
    if (preparation.status === 'failed') {
      return {
        status: 'failed',
        message: 'Fresh source worktree status could not be verified.',
        retryable: preparation.retryable,
      };
    }

    const selection = selectMessagesForForkOrBranch(source, options);
    if (!selection) {
      return {
        status: 'failed',
        message: 'The requested branch point is unavailable.',
        retryable: false,
      };
    }
    const { messagesToClone, truncated } = selection;

    const sourceProjectId = sel.projectId;
    const sourceWorktreeId = sel.worktreeId;
    const sourceProviderType = resolveTabProviderType(source);
    const sourceExecutionHarness = resolveTabExecutionHarness(source);
    const sourceSdkSessionId = source.sdkSessionId;
    const sourceSelectedRepoId = source.selectedRepoId;
    const sourceProjectsState = useProjectsStore.getState();
    const sourceProject = sourceProjectsState.projects.find(
      (project) => project.id === sourceProjectId,
    );
    const sourceWorktree =
      sourceProject && sourceProject.type !== 'cowork'
        ? sourceProject.worktrees.find(
            (worktree) => worktree.uuid === sourceWorktreeId,
          )
        : undefined;
    const sourceBranch = sourceSelectedRepoId
      ? sourceProjectsState.repoBranches[key]?.find(
          (repo) => repo.repoId === sourceSelectedRepoId,
        )?.branch
      : sourceWorktree?.branchName;
    const sourceCodexFastModeEnabled = source.codexFastModeEnabled;
    const sourceCodexSpeed = tabRequestedCodexSpeed(source);
    const sourcePendingSystemInstructions = source.pendingSystemInstructions
      ? structuredClone(source.pendingSystemInstructions)
      : undefined;
    const clonedTranscript = cloneChatTabTranscript(source, messagesToClone);
    const clonedMessages = sanitizePersistedChatMessages(
      clonedTranscript.messages,
    );
    const {
      agentArtifactCarryByTurn: clonedArtifactCarry,
      discovery: clonedDiscovery,
      pluginSelections: clonedPluginSelections,
      usage: clonedUsage,
      agentUsage: clonedAgentUsage,
      turnDiffs: clonedTurnDiffs,
    } = clonedTranscript;
    const clonedPendingPlanExit =
      !truncated && source.pendingPlanExit
        ? structuredClone(source.pendingPlanExit)
        : undefined;
    const sourcePlanMode = source.planMode;
    const sourceApprovalMode = source.approvalMode;
    const sourceProposalMode = source.proposalMode;
    const sourceThinkingLevel = source.thinkingLevel;
    const sourceModel = source.model;
    const sourceTrackedPlanId = truncated ? undefined : source.trackedPlanId;
    const sourceTrackedPlanSource = truncated
      ? undefined
      : source.trackedPlanSource;
    const sourceTrackedPlanReviewStatus = truncated
      ? undefined
      : source.trackedPlanReviewStatus;
    const sourceHasOutstandingProposal = truncated
      ? undefined
      : source.hasOutstandingProposal;
    const branchedTitle = createBranchTabTitle(source);

    if (options?.cancelled?.()) {
      return { status: 'cancelled' };
    }
    options?.onCommitted?.();

    let finishPendingBranchHandoff: (() => void) | undefined;
    const beginPendingBranchHandoff = (worktreeId: string): void => {
      finishPendingBranchHandoff ??= beginPendingWorktreeTabFork(
        sourceProjectId,
        worktreeId,
      );
    };
    const finishBranchHandoff = (): void => {
      finishPendingBranchHandoff?.();
      finishPendingBranchHandoff = undefined;
    };
    const created = await useProjectsStore
      .getState()
      .createWorktree(sourceProjectId, {
        baseWorktreeId: sel.worktreeId,
        select: false,
        ...(options?.background ? { background: true } : {}),
        ...(options?.onNeedsPerson
          ? { onNeedsPerson: options.onNeedsPerson }
          : {}),
        ...(options?.relayedAction
          ? { relayedAction: options.relayedAction }
          : {}),
        suppressStartPage: true,
        onRegistered: (worktree) => {
          beginPendingBranchHandoff(worktree.uuid);
        },
      });
    if (!created) {
      finishBranchHandoff();
      return {
        status: 'failed',
        message:
          inlineFailureText(useProjectsStore.getState().worktreeError) ??
          'Failed to create the branched worktree.',
        retryable: true,
      };
    }

    const newWorktreeId = created.id;
    beginPendingBranchHandoff(newWorktreeId);
    const newKey = worktreeKey({
      projectId: sourceProjectId,
      worktreeId: newWorktreeId,
    });
    const [sourceCwd, destinationCwd] = await Promise.all([
      window.api.getWorktreePath({
        projectId: sourceProjectId,
        worktreeId: sourceWorktreeId,
        ...(sourceSelectedRepoId ? { repoId: sourceSelectedRepoId } : {}),
      }),
      window.api.getWorktreePath({
        projectId: sourceProjectId,
        worktreeId: newWorktreeId,
        ...(sourceSelectedRepoId ? { repoId: sourceSelectedRepoId } : {}),
      }),
    ]).catch((error: unknown) => {
      finishBranchHandoff();
      throw error;
    });

    const branchResumePoint =
      sourceExecutionHarness === 'claude' && sourceSdkSessionId !== undefined
        ? resolveClaudeForkResumePoint(
            clonedMessages,
            clonedMessages[clonedMessages.length - 1]?.id,
          )
        : undefined;
    const branchRequiresResumePoint =
      sourceExecutionHarness === 'claude' && sourceSdkSessionId !== undefined;
    const carriedSdkSessionId =
      sourceExecutionHarness === 'claude' &&
      (!branchRequiresResumePoint || branchResumePoint !== undefined)
        ? sourceSdkSessionId
        : undefined;
    const branchStartsWithoutModelContext =
      (branchRequiresResumePoint && !carriedSdkSessionId) ||
      (sourceExecutionHarness === 'claude' &&
        sourceSdkSessionId === undefined &&
        (truncated || source.forkedFrom?.modelContext === 'fresh'));

    const branched: ChatTab = {
      id: nextTabId(),
      title: branchedTitle,
      messages: clonedMessages,
      status: 'idle',
      error: null,
      createdAt: new Date().toISOString(),
      datedHere: true,
      newChatStartedWatcherPending: true,
      queuedMessages: [],
      forkedFrom: {
        projectId: sourceProjectId,
        worktreeId: sourceWorktreeId,
        chatId: sourceTabId,
        ...(clonedMessages.length > 0
          ? { atMessageId: clonedMessages[clonedMessages.length - 1].id }
          : {}),
        ...(branchRequiresResumePoint && carriedSdkSessionId
          ? { resumePointRequired: true }
          : {}),
        ...(sourceExecutionHarness === 'opencode'
          ? { modelContext: 'visible-transcript' as const }
          : branchStartsWithoutModelContext
            ? { modelContext: 'fresh' as const }
            : {}),
      },
      planMode: sourcePlanMode,
      proposalMode: sourceProposalMode,
      thinkingLevel: sourceThinkingLevel,
      modelConfig: source.modelConfig,
      fastModeExplicit: source.fastModeExplicit,
      ...(sourceExecutionHarness === 'codex'
        ? { codexFastModeEnabled: Boolean(sourceCodexFastModeEnabled) }
        : {}),
      ...retainedCodexSpeedFields(source.retainedCodexSpeed),
      ...(sourceModel ? { model: sourceModel } : {}),
      ...(sourceProviderType ? { providerType: sourceProviderType } : {}),
      ...(source.executionHarness
        ? { executionHarness: source.executionHarness }
        : {}),
      ...(carriedSdkSessionId ? { sdkSessionId: carriedSdkSessionId } : {}),
      ...(carriedSdkSessionId && source.globalInstructionsSnapshot !== undefined
        ? { globalInstructionsSnapshot: source.globalInstructionsSnapshot }
        : {}),
      ...(carriedSdkSessionId ? { claudeForkSessionOnNextSend: true } : {}),
      ...(clonedPluginSelections
        ? { pluginSelections: clonedPluginSelections }
        : {}),
      ...inheritedPluginDefaultsCarry(source),
      ...(clonedDiscovery ? { discovery: clonedDiscovery } : {}),
      ...(clonedUsage ? { usage: clonedUsage } : {}),
      ...(clonedAgentUsage ? { agentUsage: clonedAgentUsage } : {}),
      ...(clonedTurnDiffs ? { turnDiffs: clonedTurnDiffs } : {}),
      ...(clonedArtifactCarry
        ? { agentArtifactCarryByTurn: clonedArtifactCarry }
        : {}),
      ...(clonedPendingPlanExit
        ? { pendingPlanExit: clonedPendingPlanExit }
        : {}),
      ...(sourceTrackedPlanId ? { trackedPlanId: sourceTrackedPlanId } : {}),
      ...(sourceTrackedPlanSource
        ? { trackedPlanSource: sourceTrackedPlanSource }
        : {}),
      ...(sourceTrackedPlanReviewStatus
        ? { trackedPlanReviewStatus: sourceTrackedPlanReviewStatus }
        : {}),
      ...(sourceHasOutstandingProposal !== undefined
        ? { hasOutstandingProposal: sourceHasOutstandingProposal }
        : {}),
      ...(sourceSelectedRepoId ? { selectedRepoId: sourceSelectedRepoId } : {}),
      ...(sourceApprovalMode ? { approvalMode: sourceApprovalMode } : {}),
      pendingSystemInstructions: withWorktreeRelocationInstruction(
        truncated || sourceExecutionHarness === 'opencode'
          ? undefined
          : sourcePendingSystemInstructions,
        sourceCwd,
        destinationCwd,
        { sourceBranch },
      ),
    };

    if (sourceExecutionHarness === 'opencode')
      prepareOpenCodeVisibleFork(branched);
    set((state) => {
      const updated: WorktreeChatState = {
        tabs: [branched],
        activeTabId: branched.id,
      };
      return {
        worktreeChats: { ...state.worktreeChats, [newKey]: updated },
      };
    });
    hydratedKeys.add(newKey);

    const branchSeed = toPersistedTab(branched);
    branchSeed.messages = [];
    delete branchSeed.approvalMode;
    delete branchSeed.sessionApprovalRules;
    let canonicalBranchPersisted = false;
    let committedApprovalMode: ApprovalMode | undefined;
    let sourceApprovalChanged = false;
    try {
      const response = await chatBackendFor({
        projectId: sourceProjectId,
      }).chat.forkOpenWorktreeTabs({
        projectId: sourceProjectId,
        sourceWorktreeId,
        destinationWorktreeId: newWorktreeId,
        selectedTab: {
          sourceTabId,
          destinationTab: branchSeed,
          ...(branchSeed.forkedFrom?.atMessageId
            ? { throughMessageId: branchSeed.forkedFrom.atMessageId }
            : {}),
        },
      });
      if (response.failureCode === 'source_approval_changed') {
        sourceApprovalChanged = true;
      } else {
        committedApprovalMode = response.selectedTabApprovalMode;
        canonicalBranchPersisted = committedApprovalMode !== undefined;
      }
    } catch {
      try {
        const canonical = await chatBackendFor({
          projectId: sourceProjectId,
        }).chat.getState({
          projectId: sourceProjectId,
          worktreeId: newWorktreeId,
        });
        const committedTab = canonical.tabsFile.tabs.find(
          (tab) => tab.id === branchSeed.id,
        );
        committedApprovalMode = committedTab?.approvalMode;
        canonicalBranchPersisted = committedApprovalMode !== undefined;
      } catch {}
    }
    if (!canonicalBranchPersisted) {
      try {
        await useProjectsStore
          .getState()
          .archiveWorktree(sourceProjectId, newWorktreeId, {
            deleteBranch: true,
          });
      } catch {
        return {
          status: 'failed',
          message:
            'The branched transcript could not be saved, and its worktree could not be removed.',
          retryable: false,
        };
      } finally {
        finishBranchHandoff();
      }
      return {
        status: 'failed',
        message: sourceApprovalChanged
          ? 'The source chat changed before it could be branched.'
          : 'The branched transcript could not be saved.',
        retryable: sourceApprovalChanged,
      };
    }

    set((state) => {
      const destination = state.worktreeChats[newKey];
      if (!destination || committedApprovalMode === undefined) return state;
      return {
        worktreeChats: {
          ...state.worktreeChats,
          [newKey]: {
            ...destination,
            tabs: destination.tabs.map((tab) =>
              tab.id === branched.id
                ? { ...tab, approvalMode: committedApprovalMode }
                : tab,
            ),
          },
        },
      };
    });

    finishBranchHandoff();
    if (!options?.background)
      get().selectWorktree(sourceProjectId, newWorktreeId);

    const branchNamingText = buildBranchChatNamingText(branched);
    if (branchNamingText) {
      useProjectsStore
        .getState()
        .enqueuePendingTaskBranchNaming(
          sourceProjectId,
          newWorktreeId,
          branchNamingText,
          {
            chatId: branched.id,
            ...(sourceSelectedRepoId
              ? { selectedRepoId: sourceSelectedRepoId }
              : {}),
          },
        );
    }

    if (clonedPluginSelections) {
      requestTabDiscovery({
        projectId: sourceProjectId,
        worktreeId: newWorktreeId,
        chatId: branched.id,
        pluginSelections: clonedPluginSelections,
        providerType: resolveDiscoveryProviderType(branched),
      });
    }

    if (
      sourceExecutionHarness === 'codex' &&
      sourceSdkSessionId &&
      !truncated
    ) {
      const sourceThreadId = sourceSdkSessionId;
      const branchedTabId = branched.id;
      const branchBaselineMessageCount = clonedMessages.length;
      const target = {
        projectId: sourceProjectId,
        worktreeId: newWorktreeId,
      };
      const repoId = sourceSelectedRepoId;
      void (async (): Promise<void> => {
        let forkedThreadIdToRollback: string | null = null;
        try {
          const { forkedThreadId } = await chatBackendFor(
            target,
          ).chat.forkCodexThread({
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            chatId: branchedTabId,
            ...(repoId ? { selectedRepoId: repoId } : {}),
            sourceThreadId,
            sourceProjectId,
            sourceWorktreeId,
            sourceChatId: sourceTabId,
            ...(clonedPluginSelections
              ? { pluginSelections: clonedPluginSelections }
              : {}),
            modelConfig: codexSpeedFields(sourceCodexSpeed),
            codexFastModeEnabled: sourceCodexFastModeEnabled,
          });
          let shouldPersistForkedThreadId = false;
          set((state) => {
            const currentWc = state.worktreeChats[worktreeKey(target)];
            if (!currentWc) return state;
            const currentBranchedTab = currentWc.tabs.find(
              (tab) => tab.id === branchedTabId,
            );
            if (!currentBranchedTab) return state;
            const shouldBackfillForkedThreadId =
              !currentBranchedTab.sdkSessionId &&
              currentBranchedTab.messages.length === branchBaselineMessageCount;
            if (!shouldBackfillForkedThreadId) {
              return state;
            }
            shouldPersistForkedThreadId = true;
            const updatedTabs = currentWc.tabs.map((t) =>
              t.id === branchedTabId
                ? { ...t, sdkSessionId: forkedThreadId }
                : t,
            );
            const updated: WorktreeChatState = {
              ...currentWc,
              tabs: updatedTabs,
            };
            return {
              worktreeChats: {
                ...state.worktreeChats,
                [worktreeKey(target)]: updated,
              },
            };
          });
          if (shouldPersistForkedThreadId) {
            forkedThreadIdToRollback = forkedThreadId;
            let disposition = await get().dispatchChatCommand(target, {
              type: 'chat.patch_tab_settings',
              tabId: branchedTabId,
              patch: { sdkSessionId: forkedThreadId },
            });
            if (
              (disposition === 'transport_failed' ||
                disposition === 'conflict') &&
              (await waitForChatScopeLive(target.projectId, target.worktreeId))
            ) {
              disposition = await get().dispatchChatCommand(target, {
                type: 'chat.patch_tab_settings',
                tabId: branchedTabId,
                patch: { sdkSessionId: forkedThreadId },
              });
            }
            if (disposition === 'transport_failed') {
              let canonicalPersistenceConfirmed: boolean | null = null;
              if (typeof chatBackendFor(target).chat.getState === 'function') {
                try {
                  const snapshot =
                    await chatBackendFor(target).chat.getState(target);
                  canonicalPersistenceConfirmed = snapshot.tabsFile.tabs.some(
                    (tab) =>
                      tab.id === branchedTabId &&
                      tab.sdkSessionId === forkedThreadId,
                  );
                } catch {}
              }
              if (canonicalPersistenceConfirmed) {
                disposition = 'accepted';
              } else if (canonicalPersistenceConfirmed === null) {
                forkedThreadIdToRollback = null;
                // eslint-disable-next-line no-console
                console.warn(
                  '[chat-branch] Codex thread persistence could not be confirmed; preserving the forked session until canonical state refreshes.',
                );
                return;
              }
            }
            if (disposition === 'accepted') {
              forkedThreadIdToRollback = null;
              get().dismissChatStateNotice(
                target.projectId,
                target.worktreeId,
                branchedTabId,
                'command_succeeded',
              );
            }
            if (disposition !== 'accepted') {
              throw new Error('Failed to persist the branched Codex thread');
            }
          }
        } catch (error: unknown) {
          reportClientAppError(error, {
            source: 'chat_tabs.codex_branch_persist',
          });
          if (forkedThreadIdToRollback) {
            const rejectedForkedThreadId = forkedThreadIdToRollback;
            set((state) => {
              const currentWc = state.worktreeChats[worktreeKey(target)];
              if (!currentWc) return state;
              const updatedTabs = currentWc.tabs.map((tab) =>
                tab.id === branchedTabId &&
                tab.sdkSessionId === rejectedForkedThreadId
                  ? { ...tab, sdkSessionId: undefined }
                  : tab,
              );
              return {
                worktreeChats: {
                  ...state.worktreeChats,
                  [worktreeKey(target)]: {
                    ...currentWc,
                    tabs: updatedTabs,
                  },
                },
              };
            });
          }
          // eslint-disable-next-line no-console
          console.warn(
            '[chat-branch] Codex thread/fork failed; branched tab will start a fresh session.',
            error,
          );
        }
      })();
    }
    return {
      status: 'created',
      projectId: sourceProjectId,
      worktreeId: newWorktreeId,
    };
  },

  openFileTab: (
    { absolutePath, filename, initialViewMode },
    target,
    options,
  ): string | null => {
    const sel = target ?? get().selectedWorktree;
    if (!sel) return null;

    const key = worktreeKey(sel);
    const wc = get().worktreeChats[key];
    const existing = wc?.tabs.find(
      (t) => t.kind === 'file' && t.filePath === absolutePath,
    );
    const previousChat = wc?.tabs.find(
      (candidate) =>
        candidate.id === wc.activeTabId && candidate.kind !== 'file',
    );
    if (existing) {
      desktopFileSessionController.refreshTab(existing.id);
      if (options?.activate !== false) {
        announceFilePanelOpen({
          worktreeKey: key,
          fileTabId: existing.id,
          previousChatTabId: previousChat?.id ?? null,
        });
        get().switchTab(existing.id, sel);
      }
      return existing.id;
    }
    const preservedTabId =
      options?.activate === false && wc?.activeTabId ? wc.activeTabId : null;
    const viewMode = resolveNewFileTabViewMode(
      { projectId: sel.projectId, worktreeId: sel.worktreeId, absolutePath },
      initialViewMode,
    );

    const revisionedLive = isScopeRevisionedLive(
      get(),
      sel.projectId,
      sel.worktreeId,
    );
    const tab: ChatTab = {
      id: nextTabId(),
      title: filename,
      kind: 'file',
      filePath: absolutePath,
      description: absolutePath,
      ...(viewMode ? { fileViewMode: viewMode } : {}),
      ...(revisionedLive ? { unstoredFile: 'pending' as const } : {}),
      messages: [],
      status: 'idle',
      error: null,
      createdAt: new Date().toISOString(),
      queuedMessages: [],
      planMode: false,
      proposalMode: 'optional',
      thinkingLevel: 'high',
      modelConfig: {
        thinkingLevel: 'high',
        speed: 'standard',
        fastMode: false,
      },
      fastModeExplicit: false,
    };

    if (preservedTabId === null) {
      announceFilePanelOpen({
        worktreeKey: key,
        fileTabId: tab.id,
        previousChatTabId: previousChat?.id ?? null,
      });
    }
    const activationToken =
      revisionedLive && preservedTabId === null
        ? beginOptimisticActiveTabSelection(
            sel.projectId,
            sel.worktreeId,
            tab.id,
          )
        : undefined;
    set((state) => {
      const currentWc = state.worktreeChats[key];
      const updated: WorktreeChatState = {
        ...currentWc,
        tabs: relabelFileTabs(currentWc ? [...currentWc.tabs, tab] : [tab]),
        activeTabId: preservedTabId ?? tab.id,
      };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
    if (revisionedLive) {
      const command: Extract<ChatCommand, { type: 'chat.create_file_tab' }> = {
        type: 'chat.create_file_tab',
        tabId: tab.id,
        filePath: absolutePath,
        title: filename,
        ...(viewMode ? { viewMode } : {}),
        ...(options?.activate === false ? { activate: false } : {}),
      };
      const creation = commitNewFileTab(
        get,
        set,
        { projectId: sel.projectId, worktreeId: sel.worktreeId },
        command,
        wc?.activeTabId,
        options?.activate === false
          ? undefined
          : (activationToken ??
              beginOptimisticActiveTabSelection(
                sel.projectId,
                sel.worktreeId,
                tab.id,
              )),
      );
      registerPendingTabCreation(
        sel.projectId,
        sel.worktreeId,
        tab.id,
        creation,
      );
    }
    return tab.id;
  },

  createEmptyFileTab: (target): string | null => {
    const sel = target ?? get().selectedWorktree;
    if (!sel) return null;

    const key = worktreeKey(sel);
    const returnTo = get().worktreeChats[key]?.activeTabId;
    const tab: ChatTab = {
      id: nextTabId(),
      title: 'Open file',
      kind: 'file',
      filePath: '',
      description: '',
      ...(isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)
        ? { unstoredFile: 'pending' as const }
        : {}),
      messages: [],
      status: 'idle',
      error: null,
      createdAt: new Date().toISOString(),
      queuedMessages: [],
      planMode: false,
      proposalMode: 'optional',
      thinkingLevel: 'high',
      modelConfig: {
        thinkingLevel: 'high',
        speed: 'standard',
        fastMode: false,
      },
      fastModeExplicit: false,
    };

    const activationToken = isScopeRevisionedLive(
      get(),
      sel.projectId,
      sel.worktreeId,
    )
      ? beginOptimisticActiveTabSelection(sel.projectId, sel.worktreeId, tab.id)
      : undefined;
    set((state) => {
      const currentWc = state.worktreeChats[key];
      const updated: WorktreeChatState = {
        ...currentWc,
        tabs: currentWc ? [...currentWc.tabs, tab] : [tab],
        activeTabId: tab.id,
      };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
    if (activationToken !== undefined) {
      const creation = commitNewFileTab(
        get,
        set,
        { projectId: sel.projectId, worktreeId: sel.worktreeId },
        {
          type: 'chat.create_file_tab',
          tabId: tab.id,
          filePath: '',
          title: tab.title,
        },
        returnTo,
        activationToken,
      );
      registerPendingTabCreation(
        sel.projectId,
        sel.worktreeId,
        tab.id,
        creation,
      );
    }
    return tab.id;
  },

  assignFileTab: (tabId, { absolutePath, filename }, target): string | null => {
    const sel = target ?? get().selectedWorktree;
    if (!sel) return null;

    const key = worktreeKey(sel);
    const wc = get().worktreeChats[key];
    const tab = wc?.tabs.find((t) => t.id === tabId && t.kind === 'file');
    if (!tab) return null;

    const existing = wc?.tabs.find(
      (t) => t.kind === 'file' && t.id !== tabId && t.filePath === absolutePath,
    );
    if (existing) {
      desktopFileSessionController.refreshTab(existing.id);
      get().switchTab(existing.id, sel);
      return existing.id;
    }

    const viewMode = resolveNewFileTabViewMode({
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      absolutePath,
    });
    const pick = isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)
      ? beginFilePick(tab, {
          title: filename,
          filePath: absolutePath,
          description: absolutePath,
          fileViewMode: viewMode ?? undefined,
          fileDiffContext: tab.fileDiffContext,
        })
      : undefined;
    set((state) => {
      const currentWc = state.worktreeChats[key];
      if (!currentWc) return state;
      const tabs = currentWc.tabs.map((candidate) => {
        if (candidate.id !== tabId || candidate.kind !== 'file') {
          return candidate;
        }
        const assigned: ChatTab = {
          ...candidate,
          title: filename,
          filePath: absolutePath,
          pendingFilePick: pick?.id,
          description: absolutePath,
        };
        if (viewMode) assigned.fileViewMode = viewMode;
        else delete assigned.fileViewMode;
        return assigned;
      });
      const updated: WorktreeChatState = {
        ...currentWc,
        tabs: relabelFileTabs(tabs),
        activeTabId: tabId,
      };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
    if (pick !== undefined) {
      let sent = false;
      void get()
        .dispatchChatCommand(
          { projectId: sel.projectId, worktreeId: sel.worktreeId },
          {
            type: 'chat.patch_tab_settings',
            tabId,
            patch: {
              filePath: absolutePath,
              title: filename,
              fileViewMode: viewMode ?? null,
            },
          },
          {
            failureNotice: FILE_TAB_FAILURE_NOTICE,
            onSubmit: (): void => {
              sent = true;
            },
          },
        )
        .then((disposition) => {
          const rollback = pick.settle(disposition, sent);
          undoFileTab(set, key, tabId, (current) => {
            if (current.pendingFilePick !== pick.id) return current;
            if (disposition === 'accepted') return 'accepted';
            const next = { ...current };
            delete next.pendingFilePick;
            if (
              !rollback ||
              hasUnsavedTextOf(tabId, absolutePath) ||
              current.filePath !== absolutePath
            )
              return next;
            return { ...next, ...rollback };
          });
        });
    }
    return tabId;
  },

  retargetFileTab: async (
    tabId,
    { absolutePath, filename, fileDiffContext },
    target,
  ): Promise<boolean> => {
    if (
      !isScopeRevisionedLive(get(), target.projectId, target.worktreeId) ||
      tabNow(get(), worktreeKey(target), tabId)?.unstoredFile === 'kept'
    ) {
      return false;
    }
    const command = {
      type: 'chat.patch_tab_settings' as const,
      tabId,
      patch: {
        filePath: absolutePath,
        title: filename,
        ...(fileDiffContext ? { fileDiffContext } : {}),
      },
    };
    let disposition = await get().dispatchChatCommand(target, command);
    if (
      (disposition === 'transport_failed' || disposition === 'conflict') &&
      (await waitForChatScopeLive(target.projectId, target.worktreeId))
    ) {
      disposition = await get().dispatchChatCommand(target, command);
    }
    if (disposition === 'accepted' && isWebCoreScope(target.projectId))
      get().refreshChatScopeRevisioned(target.projectId, target.worktreeId);
    return disposition === 'accepted';
  },

  setFileTabViewMode: (tabId, mode, target, diffContext): void => {
    const sel = target ?? get().selectedWorktree;
    if (!sel) return;
    const sequence = nextFileViewModeSequence();
    const tab = get().worktreeChats[worktreeKey(sel)]?.tabs.find(
      (candidate) => candidate.id === tabId && candidate.kind === 'file',
    );
    if (!tab) return;
    const identity = {
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      absolutePath: tab.filePath,
    };
    const rememberAppliedMode = (): void => {
      if (mode === 'diff') {
        rememberFileViewModeBeforeDiff(identity, tab.fileViewMode, {
          sequence,
          tabId,
        });
        return;
      }
      rememberFileViewModeChoice(identity, mode, { sequence, tabId });
    };

    if (
      tab.unstoredFile !== 'kept' &&
      isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)
    ) {
      void (async (): Promise<void> => {
        const command = {
          type: 'chat.patch_tab_settings' as const,
          tabId,
          patch: {
            fileViewMode: mode,
            ...(diffContext ? { fileDiffContext: diffContext } : {}),
          },
        };
        const options = { failureNotice: FILE_TAB_FAILURE_NOTICE };
        let disposition = await get().dispatchChatCommand(
          sel,
          command,
          options,
        );
        if (
          (disposition === 'transport_failed' || disposition === 'conflict') &&
          (await waitForChatScopeLive(sel.projectId, sel.worktreeId))
        ) {
          disposition = await get().dispatchChatCommand(sel, command, options);
        }
        if (disposition === 'accepted') {
          rememberAppliedMode();
          get().dismissChatStateNotice(
            sel.projectId,
            sel.worktreeId,
            tabId,
            'command_succeeded',
          );
        }
      })();
      return;
    }

    rememberAppliedMode();
    const key = worktreeKey(sel);
    let changed = false;
    set((state) => {
      const currentWc = state.worktreeChats[key];
      if (!currentWc) return state;

      const tabs = currentWc.tabs.map((tab) => {
        if (tab.id !== tabId || tab.kind !== 'file') {
          return tab;
        }
        if (tab.fileViewMode === mode && !diffContext) {
          return tab;
        }
        changed = true;
        return {
          ...tab,
          fileViewMode: mode,
          ...(diffContext ? { fileDiffContext: diffContext } : {}),
        };
      });

      if (!changed) {
        return state;
      }

      const updated: WorktreeChatState = { ...currentWc, tabs };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
  },

  closeTab: (tabId, options): void => {
    let projectId: string;
    let worktreeId: string;
    if (options?.projectId && options?.worktreeId) {
      projectId = options.projectId;
      worktreeId = options.worktreeId;
    } else {
      const sel = get().selectedWorktree;
      if (!sel) return;
      projectId = sel.projectId;
      worktreeId = sel.worktreeId;
    }
    const key = `${projectId}/${worktreeId}`;

    const targetWc = get().worktreeChats[key];
    if (!targetWc) return;
    const tab = targetWc.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    if (closeOwedNewChat({ projectId, worktreeId, chatId: tabId })) return;
    const eagerCreation = pendingEagerChatCreation({
      projectId,
      worktreeId,
      chatId: tabId,
    });
    if (eagerCreation) {
      void eagerCreation.then((ready) => {
        if (ready) get().closeTab(tabId, { ...options, projectId, worktreeId });
      });
      return;
    }
    if (get().closingChatTabs[key]?.has(tabId)) return;
    const createdFallbackTabRef: { current: ChatTab | null } = {
      current: null,
    };
    const closeSequence = nextFileViewModeSequence();

    if (tab.kind === 'file' && options?.force !== true) {
      if (desktopFileSessionController.isDirty(tabId)) {
        const fileKey = desktopFileSessionController.getFileKey(tabId);
        const closeTarget = { projectId, worktreeId, tabId };
        if (useFileTabUiStore.getState().autoSaveEnabled) {
          void desktopFileSessionController.saveTab(tabId).then((saved) => {
            if (!saved) return;
            if (desktopFileSessionController.isDirty(tabId)) return;
            if (
              fileKey &&
              !desktopFileSessionController.matches(tabId, fileKey)
            ) {
              return;
            }
            const wc = chatStoreApi().getState().worktreeChats[key];
            if (!wc || !wc.tabs.some((t) => t.id === tabId)) return;
            chatStoreApi().getState().closeTab(closeTarget.tabId, {
              force: true,
              projectId: closeTarget.projectId,
              worktreeId: closeTarget.worktreeId,
            });
          });
        } else if (fileKey) {
          useFileTabUiStore.getState().requestUnsavedClose({
            tabId,
            fileKey,
            projectId,
            worktreeId,
            title: tab.title,
            filePath: tab.filePath ?? '',
          });
        }
        if (useFileTabUiStore.getState().autoSaveEnabled || fileKey) {
          return;
        }
      }
    }

    const queuedHookQueueId = getOnlyQueuedHookPlaceholderQueueId(tab);

    const closeBlocker = getChatTabCloseBlocker(tab, projectId, worktreeId);
    if (closeBlocker !== null) {
      notifyCloseBlocked([closeBlocker]);
      return;
    }

    const shouldArchive =
      shouldArchiveChatTargetOnClose(projectId, worktreeId) &&
      queuedHookQueueId === null &&
      chatTabHasArchivableHistory(tab);

    const closeRequest = Symbol();
    const markClosePending = (): void => {
      set((state) => {
        const pending = new Map(state.closingChatTabs[key]);
        pending.set(tabId, closeRequest);
        return {
          closingChatTabs: {
            ...state.closingChatTabs,
            [key]: pending,
          },
        };
      });
    };

    const clearClosePending = (): void => {
      set((state) => {
        const current = state.closingChatTabs[key];
        if (current?.get(tabId) !== closeRequest) return state;
        const remaining = new Map(current);
        remaining.delete(tabId);
        const closingChatTabs = { ...state.closingChatTabs };
        if (remaining.size === 0) {
          delete closingChatTabs[key];
        } else {
          closingChatTabs[key] = remaining;
        }
        return { closingChatTabs };
      });
    };

    const finalizeClose = (
      resolvedReplacementTab?: ChatTab,
      useCommittedProjection = false,
    ): void => {
      const currentTab = get().worktreeChats[key]?.tabs.find(
        (t) => t.id === tabId,
      );
      const closedTab =
        currentTab !== undefined &&
        currentTab.kind === tab.kind &&
        currentTab.filePath === tab.filePath
          ? currentTab
          : tab;
      forgetClosedLayoutChoice(key, [tabId]);
      rememberClosedFileTabViewModes(
        projectId,
        worktreeId,
        [closedTab],
        closeSequence,
      );
      if (tab.kind !== 'file') {
        void useClaudeTerminalStore
          .getState()
          .cleanup(projectId, worktreeId, tabId, 'chat-closed')
          .catch(() => {});
      }

      set((state) => {
        const wc = state.worktreeChats[key];
        if (!wc) return state;

        const pending = {
          pendingQuestions: removePendingQuestionsForChats(
            state.pendingQuestions,
            projectId,
            worktreeId,
            [tabId],
          ),
          pendingApprovals: removePendingApprovalsForChats(
            state.pendingApprovals,
            projectId,
            worktreeId,
            [tabId],
          ),
        };
        if (useCommittedProjection) return pending;

        const remaining = wc.tabs.filter((t) => t.id !== tabId);

        let updated: WorktreeChatState | null = null;
        if (remaining.length === 0) {
          if (!hydratedKeys.has(key)) {
            const nextChats = { ...state.worktreeChats };
            delete nextChats[key];
            let nextUnread = state.unreadWorktreeKeys;
            if (nextUnread.has(key)) {
              nextUnread = new Set(
                Array.from(nextUnread).filter((entry) => entry !== key),
              );
            }

            return {
              worktreeChats: nextChats,
              unreadWorktreeKeys: nextUnread,
              ...pending,
            };
          }

          const replacement =
            resolvedReplacementTab ??
            createResolvedReplacementTab(
              state,
              projectId,
              worktreeId,
              nextTabId(),
            );
          updated = {
            tabs: [replacement],
            activeTabId: replacement.id,
            lastActiveEditableChatId: replacement.id,
            ...(resolveTabProviderType(replacement)
              ? { lastActiveChatProvider: resolveTabProviderType(replacement) }
              : {}),
          };
          createdFallbackTabRef.current = updated.tabs[0] ?? null;
        } else {
          const newActiveId =
            wc.activeTabId === tabId
              ? activeTabCloseSuccessor(
                  closedTab,
                  remaining,
                  remaining[remaining.length - 1],
                  wc.lastActiveEditableChatId,
                ).id
              : wc.activeTabId;
          const dismissedAt = Date.now();
          const tabs = remaining.map((t) =>
            t.id === newActiveId && t.kind !== 'file'
              ? { ...t, unread: false, attentionDismissedAt: dismissedAt }
              : t,
          );
          updated = buildClosedTabsState(wc, tabs, newActiveId);
        }

        if (!updated) {
          return state;
        }
        const nextUnread = pruneUnreadWorktreeKey(
          state.unreadWorktreeKeys,
          key,
          updated.tabs,
        );

        return {
          worktreeChats: { ...state.worktreeChats, [key]: updated },
          unreadWorktreeKeys: nextUnread,
          ...pending,
        };
      });
      if (!shownElsewhere(get(), key, tabId)) get().clearTabDraft(tabId);
      if (!shouldArchive) removePromptStash(tabId);
      get().clearPendingEditorSelections(tabId);
      clearChatScrollPosition(tabId);
      useIngestionLagStore.getState().clearForChat({
        projectId,
        worktreeId,
        chatId: tabId,
      });
      useOllamaConnectionBannerStore
        .getState()
        .clearChat({ projectId, worktreeId, chatId: tabId });
      if (tab.kind === 'file') {
        desktopFileSessionController.releaseTab(tabId);
        clearEditorScrollPosition(tabId);
        clearFileViewerScrollPosition(tabId);
      }
      const createdFallbackTab = createdFallbackTabRef.current;
      if (createdFallbackTab) {
        scheduleEmptyTabPluginSelectionSanitization({
          projectId,
          worktreeId,
          chatId: createdFallbackTab.id,
          providerType: resolveDiscoveryProviderType(createdFallbackTab),
        });
      }
    };

    if (tab.unstoredFile === 'kept') {
      finalizeClose();
      return;
    }

    if (
      isScopeRevisionedLive(get(), projectId, worktreeId) &&
      queuedHookQueueId === null
    ) {
      const replacementTabId =
        targetWc.tabs.length === 1 && hydratedKeys.has(key)
          ? nextTabId()
          : undefined;
      const mode = shouldArchive
        ? ('archive' as const)
        : tab.kind === 'file' || !chatTabHasConversationContent(tab)
          ? ('discard_empty' as const)
          : ('discard' as const);
      markClosePending();
      const closeToken = beginOptimisticTabClose(projectId, worktreeId, [
        tabId,
      ]);
      let closeRevision: number | undefined;
      void (async (): Promise<{
        disposition: ChatCommandDisposition;
        resolvedReplacementTab: ChatTab | undefined;
      }> => {
        const resolvedReplacementTab = replacementTabId
          ? await createPersistedReplacementTab(
              get(),
              projectId,
              worktreeId,
              replacementTabId,
            )
          : undefined;
        const disposition = await get().dispatchChatCommand(
          { projectId, worktreeId },
          {
            type: 'chat.close_tab',
            tabId,
            mode,
            ...(replacementTabId ? { replacementTabId } : {}),
            ...(resolvedReplacementTab
              ? {
                  replacementTab: replacementTabCommand(resolvedReplacementTab),
                }
              : {}),
          },
          {
            onResult: (result): void => {
              closeRevision = result.revision;
            },
            rollback: (): void =>
              rollbackOptimisticTabClose(projectId, worktreeId, closeToken),
            reconcile: (result): void =>
              confirmOptimisticTabClose(
                projectId,
                worktreeId,
                closeToken,
                result.revision,
              ),
            failureNotice: CLOSE_FAILURE_NOTICE,
          },
        );
        if (disposition !== 'accepted') {
          rollbackOptimisticTabClose(projectId, worktreeId, closeToken);
        }
        return { disposition, resolvedReplacementTab };
      })()
        .then(({ disposition, resolvedReplacementTab }) => {
          const useCommittedProjection = isPipelineEditorTurnTarget(
            projectId,
            worktreeId,
          );
          if (
            disposition === 'accepted' &&
            !workflowTabRestoredAfterClose(
              get(),
              { projectId, worktreeId },
              tabId,
              closeToken,
              closeRevision,
            )
          ) {
            finalizeClose(resolvedReplacementTab, useCommittedProjection);
          }
          if (
            disposition === 'accepted' &&
            useCommittedProjection &&
            isChatScopeCommandBlocked(get(), projectId, worktreeId)
          ) {
            get().recoverChatScopeAfterReconnect(projectId, worktreeId);
          }
          settleOptimisticTabClose(closeToken, disposition === 'accepted');
          clearClosePending();
        })
        .catch((error: unknown) => {
          rollbackOptimisticTabClose(projectId, worktreeId, closeToken);
          settleOptimisticTabClose(closeToken, false);
          clearClosePending();
          reportRendererConsoleError('Failed to prepare chat tab close', {
            error,
          });
        });
      return;
    }

    if (shouldArchive) {
      const chatApi = chatBackendFor({ projectId }).chat;
      if (typeof chatApi?.archiveTab !== 'function') {
        return;
      }
      markClosePending();
      void chatApi
        .archiveTab({ projectId, worktreeId, tabId: tab.id })
        .then((summaries) => {
          set((state) => ({
            archivedChats: { ...state.archivedChats, [key]: summaries },
          }));
          finalizeClose();
          clearClosePending();
        })
        .catch((error: unknown) => {
          clearClosePending();
          // eslint-disable-next-line no-console
          console.error('Failed to archive chat tab on close', error);
          set((state) =>
            chatArchiveRefusedNotice(state, projectId, worktreeId, error),
          );
        });
      return;
    }

    if (queuedHookQueueId !== null) {
      markClosePending();
      void localChatBackend()
        .chat.cancelQueuedHookChat({ queueId: queuedHookQueueId })
        .then(({ cancelled }) => {
          if (!cancelled) {
            clearClosePending();
            return;
          }
          finalizeClose();
          clearClosePending();
        })
        .catch(() => {
          clearClosePending();
        });
      return;
    }

    finalizeClose();
    if (isScopeRevisionedLive(get(), projectId, worktreeId)) {
      const mode =
        tab.kind === 'file' || !chatTabHasConversationContent(tab)
          ? ('discard_empty' as const)
          : ('discard' as const);
      void get().dispatchChatCommand(
        { projectId, worktreeId },
        { type: 'chat.close_tab', tabId, mode },
        { failureNotice: CLOSE_FAILURE_NOTICE },
      );
    }
  },

  closeTabs: (targetIds, target): void => {
    const sel = target ?? get().selectedWorktree;
    if (!sel) return;
    const key = worktreeKey(sel);
    const targetIdSet = new Set(targetIds);
    let closedNewChat = false;
    for (const { id } of get().worktreeChats[key]?.tabs ?? [])
      if (targetIdSet.has(id) && closeOwedNewChat({ ...sel, chatId: id }, true))
        closedNewChat = true;
    const newChatCloses = newChatClosesSettled(key);
    const wc = get().worktreeChats[key];
    if (!wc) return;

    const skippedBlockers: ChatCloseBlocker[] = [];
    const idsToClose = wc.tabs
      .filter((t) => {
        if (!targetIdSet.has(t.id)) return false;
        if (t.kind === 'file') {
          if (desktopFileSessionController.isDirty(t.id)) return false;
          if (t.unstoredFile !== 'kept') return true;
          get().closeTab(t.id, sel);
          return false;
        }
        const blocker = getChatTabCloseBlocker(
          t,
          sel.projectId,
          sel.worktreeId,
        );
        if (blocker !== null) skippedBlockers.push(blocker);
        return blocker === null;
      })
      .map((t) => t.id);

    notifyCloseBlocked(skippedBlockers);
    const hasNoChat = (): boolean =>
      get().worktreeChats[key]?.tabs.every((tab) => tab.kind === 'file') ===
      true;
    const ensureChatLeft = (): void => {
      if (closedNewChat && hasNoChat())
        void get().ensureWorktreeHasChatTab(sel, { preserveActiveTab: true });
    };
    if (idsToClose.length < Math.max(wc.tabs.length, 1)) ensureChatLeft();
    if (idsToClose.length === 0) return;
    const unsentAtClick = new Map(
      wc.tabs.map((tab) => [tab.id, unsentWork(get(), tab)]),
    );

    const idsToCloseSet = new Set(idsToClose);
    const createdFallbackTabRef: { current: ChatTab | null } = {
      current: null,
    };
    const closeSequence = nextFileViewModeSequence();
    const fileTabIdsToClose = wc.tabs
      .filter((t) => idsToCloseSet.has(t.id) && t.kind === 'file')
      .map((t) => t.id);
    const chatTabIdsToClose = wc.tabs
      .filter((t) => idsToCloseSet.has(t.id) && t.kind !== 'file')
      .map((t) => t.id);
    const archiveTargets = wc.tabs
      .filter(
        (t) =>
          shouldArchiveChatTargetOnClose(sel.projectId, sel.worktreeId) &&
          idsToCloseSet.has(t.id) &&
          getOnlyQueuedHookPlaceholderQueueId(t) === null &&
          t.kind !== 'file' &&
          (t.transcript?.messageCount ??
            t.transcript?.committedMessageCount ??
            t.messages.length) > 0,
      )
      .map((t) => ({ tabId: t.id }));
    const archiveTargetIds = new Set(
      archiveTargets.map((target) => target.tabId),
    );
    const nonArchiveIdsToClose = idsToClose.filter(
      (id) => !archiveTargetIds.has(id),
    );
    const discardModeById = new Map<string, 'discard_empty' | 'discard'>(
      wc.tabs
        .filter(
          (t) =>
            idsToCloseSet.has(t.id) &&
            !archiveTargetIds.has(t.id) &&
            t.queuedHookPlaceholder !== true,
        )
        .map((t) => [
          t.id,
          t.kind === 'file' || !chatTabHasConversationContent(t)
            ? 'discard_empty'
            : 'discard',
        ]),
    );
    const hookClose = Symbol();
    const markHookClosing = (
      tabIds: readonly string[],
      closing: boolean,
    ): void => {
      set((state) => {
        const pending = new Map(state.closingChatTabs[key]);
        for (const id of tabIds) {
          if (closing) pending.set(id, hookClose);
          else if (pending.get(id) === hookClose) pending.delete(id);
        }
        const closingChatTabs = { ...state.closingChatTabs };
        if (pending.size > 0) closingChatTabs[key] = pending;
        else delete closingChatTabs[key];
        return { closingChatTabs };
      });
    };
    const closeQueuedHookPlaceholders = async (
      closeIds: string[],
    ): Promise<string[]> => {
      const closeIdSet = new Set(closeIds);
      const queuedHookTargets = wc.tabs
        .filter((tab) => closeIdSet.has(tab.id))
        .map((tab) => ({
          tabId: tab.id,
          queueId: getOnlyQueuedHookPlaceholderQueueId(tab),
        }))
        .filter(
          (target): target is { tabId: string; queueId: string } =>
            target.queueId !== null,
        );

      if (queuedHookTargets.length === 0) {
        return closeIds;
      }

      markHookClosing(
        queuedHookTargets.map(({ tabId }) => tabId),
        true,
      );
      const nextCloseIds = new Set(closeIds);
      for (const target of queuedHookTargets) {
        try {
          const { cancelled } =
            await localChatBackend().chat.cancelQueuedHookChat({
              queueId: target.queueId,
            });
          if (!cancelled) {
            nextCloseIds.delete(target.tabId);
          }
        } catch {
          nextCloseIds.delete(target.tabId);
        }
        if (!nextCloseIds.has(target.tabId))
          markHookClosing([target.tabId], false);
      }

      return closeIds.filter((id) => nextCloseIds.has(id));
    };

    const finalizeClose = (
      closeIds: string[],
      summaries: ArchivedChatSummary[] | null,
      resolvedReplacementTab?: ChatTab,
      useCommittedProjection = false,
      leaveEmpty = false,
    ): void => {
      const closeIdSet = new Set(closeIds);
      markHookClosing(closeIds, false);
      forgetClosedLayoutChoice(key, closeIds);
      const currentTabs = get().worktreeChats[key]?.tabs ?? [];
      rememberClosedFileTabViewModes(
        sel.projectId,
        sel.worktreeId,
        closeIds.flatMap((id) => {
          const original = wc.tabs.find((t) => t.id === id);
          if (!original) return [];
          const current = currentTabs.find((t) => t.id === id);
          const closed =
            current !== undefined &&
            current.kind === original.kind &&
            current.filePath === original.filePath
              ? current
              : original;
          return [closed];
        }),
        closeSequence,
      );
      set((state) => {
        const current = state.worktreeChats[key];
        if (!current) return state;

        const pending = {
          pendingQuestions: removePendingQuestionsForChats(
            state.pendingQuestions,
            sel.projectId,
            sel.worktreeId,
            closeIdSet,
          ),
          pendingApprovals: removePendingApprovalsForChats(
            state.pendingApprovals,
            sel.projectId,
            sel.worktreeId,
            closeIdSet,
          ),
        };
        if (useCommittedProjection) return pending;

        const remaining = current.tabs.filter((t) => !closeIdSet.has(t.id));

        let updated: WorktreeChatState | null = null;
        if (remaining.length === 0 && leaveEmpty) {
          updated = { ...current, tabs: [], activeTabId: '' };
        } else if (remaining.length === 0) {
          if (!hydratedKeys.has(key)) {
            const nextChats = { ...state.worktreeChats };
            delete nextChats[key];
            let nextUnread = state.unreadWorktreeKeys;
            if (nextUnread.has(key)) {
              nextUnread = new Set(
                Array.from(nextUnread).filter((entry) => entry !== key),
              );
            }

            return {
              worktreeChats: nextChats,
              unreadWorktreeKeys: nextUnread,
              ...pending,
              ...(summaries
                ? {
                    archivedChats: { ...state.archivedChats, [key]: summaries },
                  }
                : {}),
            };
          }

          const replacement =
            resolvedReplacementTab ??
            createResolvedReplacementTab(
              state,
              sel.projectId,
              sel.worktreeId,
              nextTabId(),
            );
          updated = {
            tabs: [replacement],
            activeTabId: replacement.id,
            lastActiveEditableChatId: replacement.id,
            ...(resolveTabProviderType(replacement)
              ? { lastActiveChatProvider: resolveTabProviderType(replacement) }
              : {}),
          };
          createdFallbackTabRef.current = updated.tabs[0] ?? null;
        } else {
          let newActiveId = current.activeTabId;
          if (closeIdSet.has(current.activeTabId)) {
            const previousActiveIndex = current.tabs.findIndex(
              (t) => t.id === current.activeTabId,
            );
            const nextActive = activeTabCloseSuccessor(
              current.tabs[previousActiveIndex],
              remaining,
              remaining[Math.min(previousActiveIndex, remaining.length - 1)],
              current.lastActiveEditableChatId,
            );
            if (!nextActive) {
              return state;
            }
            newActiveId = nextActive.id;
          }

          const dismissedAt = Date.now();
          const tabs = remaining.map((t) =>
            t.id === newActiveId && t.kind !== 'file'
              ? { ...t, unread: false, attentionDismissedAt: dismissedAt }
              : t,
          );
          updated = buildClosedTabsState(current, tabs, newActiveId);
        }
        const stillHasUnread = updated.tabs.some((t) => t.unread === true);
        let nextUnread = state.unreadWorktreeKeys;
        if (!stillHasUnread && nextUnread.has(key)) {
          nextUnread = new Set(Array.from(nextUnread).filter((k) => k !== key));
        }

        return {
          worktreeChats: { ...state.worktreeChats, [key]: updated },
          unreadWorktreeKeys: nextUnread,
          ...pending,
          ...(summaries
            ? { archivedChats: { ...state.archivedChats, [key]: summaries } }
            : {}),
        };
      });

      for (const id of closeIds) {
        if (!shownElsewhere(get(), key, id)) get().clearTabDraft(id);
        if (!archiveTargetIds.has(id)) removePromptStash(id);
        get().clearPendingEditorSelections(id);
        clearChatScrollPosition(id);
        useIngestionLagStore.getState().clearForChat({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId: id,
        });
        useOllamaConnectionBannerStore.getState().clearChat({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId: id,
        });
      }
      for (const id of fileTabIdsToClose.filter((fileTabId) =>
        closeIdSet.has(fileTabId),
      )) {
        desktopFileSessionController.releaseTab(id);
        clearEditorScrollPosition(id);
        clearFileViewerScrollPosition(id);
      }
      const createdFallbackTab = createdFallbackTabRef.current;
      if (createdFallbackTab) {
        scheduleEmptyTabPluginSelectionSanitization({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId: createdFallbackTab.id,
          providerType: resolveDiscoveryProviderType(createdFallbackTab),
        });
      }
      for (const id of chatTabIdsToClose.filter((chatTabId) =>
        closeIdSet.has(chatTabId),
      )) {
        void useClaudeTerminalStore
          .getState()
          .cleanup(sel.projectId, sel.worktreeId, id, 'chat-closed')
          .catch(() => {});
      }
    };

    if (isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)) {
      let closeToken: number | undefined;
      void closeQueuedHookPlaceholders(idsToClose)
        .then(async (cancelledIds) => {
          if (cancelledIds.length === 0) return;
          const creations = await Promise.all(
            cancelledIds.flatMap(
              (id) =>
                inFlightTabCreation(sel.projectId, sel.worktreeId, id) ?? [],
            ),
          );
          if (creations.some((outcome) => outcome !== 'accepted')) return;
          const preparedReplacementTab =
            cancelledIds.length === wc.tabs.length && hydratedKeys.has(key)
              ? await createPersistedReplacementTab(
                  get(),
                  sel.projectId,
                  sel.worktreeId,
                  nextTabId(),
                )
              : undefined;
          const closeIds = cancelledIds.filter((id) => {
            const tab = get().worktreeChats[key]?.tabs.find(
              (entry) => entry.id === id,
            );
            if (!tab) return true;
            if (tab.kind === 'file')
              return !desktopFileSessionController.isDirty(id);
            return (
              getChatTabCloseBlocker(tab, sel.projectId, sel.worktreeId) ===
                null && unsentWork(get(), tab) === unsentAtClick.get(id)
            );
          });
          if (closeIds.length === 0) return ensureChatLeft();
          const resolvedReplacementTab =
            closeIds.length === wc.tabs.length
              ? preparedReplacementTab
              : undefined;
          const targets: Array<{
            tabId: string;
            mode: 'archive' | 'discard_empty' | 'discard';
          }> = [];
          for (const tabId of closeIds) {
            if (archiveTargetIds.has(tabId)) {
              targets.push({ tabId, mode: 'archive' });
              continue;
            }
            const mode = discardModeById.get(tabId);
            if (mode) targets.push({ tabId, mode });
          }

          if (targets.length === 0) {
            if (!resolvedReplacementTab) {
              finalizeClose(closeIds, null);
              return;
            }
            const disposition = await get().dispatchChatCommand(
              { projectId: sel.projectId, worktreeId: sel.worktreeId },
              replacementTabCommand(resolvedReplacementTab),
              { failureNotice: CLOSE_FAILURE_NOTICE },
            );
            if (disposition === 'accepted') {
              finalizeClose(closeIds, null, resolvedReplacementTab);
            }
            return;
          }

          const activeCloseToken = beginOptimisticTabClose(
            sel.projectId,
            sel.worktreeId,
            targets.map((target) => target.tabId),
          );
          closeToken = activeCloseToken;
          let closeRevision: number | undefined;
          const disposition = await get().dispatchChatCommand(
            { projectId: sel.projectId, worktreeId: sel.worktreeId },
            {
              type: 'chat.close_tabs',
              targets,
              ...(resolvedReplacementTab
                ? {
                    replacementTabId: resolvedReplacementTab.id,
                    replacementTab: replacementTabCommand(
                      resolvedReplacementTab,
                    ),
                  }
                : {}),
            },
            {
              onResult: (result): void => {
                closeRevision = result.revision;
              },
              rollback: (): void =>
                rollbackOptimisticTabClose(
                  sel.projectId,
                  sel.worktreeId,
                  activeCloseToken,
                ),
              reconcile: (result): void =>
                confirmOptimisticTabClose(
                  sel.projectId,
                  sel.worktreeId,
                  activeCloseToken,
                  result.revision,
                ),
              failureNotice: CLOSE_FAILURE_NOTICE,
            },
          );
          if (disposition !== 'accepted') {
            rollbackOptimisticTabClose(
              sel.projectId,
              sel.worktreeId,
              activeCloseToken,
            );
            ensureChatLeft();
          }
          if (disposition === 'accepted') {
            const current = get();
            const useCommittedProjection = isPipelineEditorTurnTarget(
              sel.projectId,
              sel.worktreeId,
            );
            const stillClosed = closeIds.filter(
              (tabId) =>
                !workflowTabRestoredAfterClose(
                  current,
                  sel,
                  tabId,
                  activeCloseToken,
                  closeRevision,
                ),
            );
            if (stillClosed.length > 0) {
              finalizeClose(
                stillClosed,
                null,
                resolvedReplacementTab,
                useCommittedProjection,
                closedNewChat,
              );
            }
            if ((closedNewChat || preparedReplacementTab) && hasNoChat())
              void (async (): Promise<void> => {
                await newChatCloses;
                refreshChatScopeRevisioned(sel.projectId, sel.worktreeId);
                await waitForChatScopeLive(sel.projectId, sel.worktreeId);
                if (hasNoChat())
                  await get().ensureWorktreeHasChatTab(sel, {
                    preserveActiveTab: true,
                  });
              })();
            if (
              useCommittedProjection &&
              isChatScopeCommandBlocked(get(), sel.projectId, sel.worktreeId)
            ) {
              get().recoverChatScopeAfterReconnect(
                sel.projectId,
                sel.worktreeId,
              );
            }
          }
          settleOptimisticTabClose(
            activeCloseToken,
            disposition === 'accepted',
          );
        })
        .catch((error: unknown) => {
          if (closeToken !== undefined) {
            rollbackOptimisticTabClose(
              sel.projectId,
              sel.worktreeId,
              closeToken,
            );
            settleOptimisticTabClose(closeToken, false);
          }
          reportRendererConsoleError('Failed to prepare bulk chat tab close', {
            error,
          });
        })
        .finally(() => markHookClosing(idsToClose, false));
      return;
    }

    if (archiveTargets.length === 0) {
      const hasQueuedHookPlaceholder = idsToClose.some((id) => {
        const target = wc.tabs.find((tab) => tab.id === id);
        return getOnlyQueuedHookPlaceholderQueueId(target) !== null;
      });
      if (!hasQueuedHookPlaceholder) {
        finalizeClose(idsToClose, null);
        return;
      }

      void closeQueuedHookPlaceholders(idsToClose).then((closeIds) => {
        if (closeIds.length > 0) {
          finalizeClose(closeIds, null);
        }
      });
      return;
    }

    const chatApi = chatBackendFor(sel).chat;
    if (typeof chatApi?.archiveTab !== 'function') {
      if (nonArchiveIdsToClose.length > 0) {
        void closeQueuedHookPlaceholders(nonArchiveIdsToClose).then(
          (closeIds) => {
            if (closeIds.length > 0) {
              finalizeClose(closeIds, null);
            }
          },
        );
      }
      return;
    }

    void (async (): Promise<void> => {
      let latest: ArchivedChatSummary[] | null = null;
      const archivedIdsToClose: string[] = [];
      for (const target of archiveTargets) {
        try {
          latest = await chatApi.archiveTab({
            projectId: sel.projectId,
            worktreeId: sel.worktreeId,
            tabId: target.tabId,
          });
          archivedIdsToClose.push(target.tabId);
        } catch (error: unknown) {
          // eslint-disable-next-line no-console
          console.error('Failed to archive chat tab on bulk close', error);
          set((state) =>
            chatArchiveRefusedNotice(
              state,
              sel.projectId,
              sel.worktreeId,
              error,
            ),
          );
          const closeIds = await closeQueuedHookPlaceholders([
            ...nonArchiveIdsToClose,
            ...archivedIdsToClose,
          ]);
          if (closeIds.length > 0) {
            finalizeClose(closeIds, latest);
          }
          return;
        }
      }
      const closeIds = await closeQueuedHookPlaceholders(idsToClose);
      if (closeIds.length > 0) {
        finalizeClose(closeIds, latest);
      }
    })();
  },

  switchTab: (tabId, target): void => {
    const sel = target ?? activeChatSelection(get());
    if (!sel) return;

    const key = worktreeKey(sel);
    const currentChatState = get().worktreeChats[key];
    const targetTab = currentChatState?.tabs.find((t) => t.id === tabId);
    recordExplicitEntryTab(key, tabId);

    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;
      const dismissedAt = Date.now();
      const tabs = wc.tabs.map((t) =>
        t.id === tabId
          ? { ...t, unread: false, attentionDismissedAt: dismissedAt }
          : t,
      );
      const updated = { ...activateTabInChatState(wc, tabId), tabs };
      const nextUnread = pruneUnreadWorktreeKey(
        state.unreadWorktreeKeys,
        key,
        updated.tabs,
      );

      return {
        worktreeChats: {
          ...state.worktreeChats,
          [key]: updated,
        },
        unreadWorktreeKeys: nextUnread,
      };
    });

    if (
      targetTab?.queuedHookPlaceholder !== true &&
      targetTab?.unstoredFile !== 'kept' &&
      isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)
    ) {
      void Promise.all([
        dispatchRevisionedTabActivation(get, sel, tabId),
        ...(isPairedComputerId(sel.projectId)
          ? []
          : [
              get().dispatchChatCommand(sel, {
                type: 'chat.mark_read',
                chatId: tabId,
              }),
              get().dispatchChatCommand(sel, {
                type: 'chat.dismiss_attention',
                chatId: tabId,
              }),
            ]),
      ]);
    }

    if (isPairedComputerId(sel.projectId))
      queueMicrotask(() =>
        get().acknowledgeShownPairedChat({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId: tabId,
        }),
      );

    if (
      shouldRequestVisibleTabDiscovery({
        chatId: tabId,
        tab: targetTab,
        tabDiscoveryLoading: get().tabDiscoveryLoading,
      })
    ) {
      requestTabDiscovery({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId: tabId,
        pluginSelections:
          targetTab?.pluginSelections ??
          getDefaultPlugins(
            sel.projectId,
            sel.worktreeId,
            get().worktreeDefaultPlugins,
          ),
        providerType: resolveDiscoveryProviderType(targetTab),
      });
    }
  },

  reorderTabs: (fromTabId, dropTarget, target): void => {
    const state = get();
    const sel = target ?? state.selectedWorktree;
    if (!sel || dropTarget?.tabId === fromTabId) return;
    const { projectId, worktreeId } = sel;
    if (isChatScopeCommandBlocked(state, projectId, worktreeId)) return;

    const key = worktreeKey(sel);
    const revisioned = isScopeRevisionedLive(state, projectId, worktreeId);
    if (revisioned && isPipelineEditorTurnTarget(projectId, worktreeId)) {
      const predecessor = workflowTabReorders.get(key) ?? Promise.resolve();
      const pending = predecessor
        .then(async (previous) => {
          if (previous === false) return false;
          if (!(await waitForWorkflowReorderCreations(get, sel))) return;
          const current = get();
          const scope = current.chatStateSync[key];
          const chat = current.worktreeChats[key];
          if (scope?.phase !== 'live' || scope.revision === null || !chat)
            return;
          const next = orderAfterTabMove(chat.tabs, fromTabId, dropTarget);
          if (!next) return;
          return dispatchWorkflowTabChange(
            get,
            sel,
            { type: 'chat.reorder_tabs', tabIds: next.map(({ id }) => id) },
            scope.revision,
          );
        })
        .catch((error: unknown) => {
          reportClientAppError(error, { source: 'chat_tabs.reorder_workflow' });
          return false;
        })
        .finally(() => {
          if (workflowTabReorders.get(key) === pending)
            workflowTabReorders.delete(key);
        });
      workflowTabReorders.set(key, pending);
      return;
    }

    const wc = state.worktreeChats[key];
    if (!wc) return;
    const next = orderAfterTabMove(wc.tabs, fromTabId, dropTarget);
    if (!next) return;
    set({
      worktreeChats: { ...state.worktreeChats, [key]: { ...wc, tabs: next } },
    });
    if (revisioned) {
      void state.dispatchChatCommand(
        sel,
        { type: 'chat.reorder_tabs', tabIds: next.map(({ id }) => id) },
        { failureNotice: TAB_ORDER_FAILURE_NOTICE },
      );
    }
  },

  setTabPinned: (tabId, pinned, target): void => {
    const sel = target ?? get().selectedWorktree;
    if (!sel) return;
    const key = worktreeKey(sel);
    const state = get();
    if (isChatScopeCommandBlocked(state, sel.projectId, sel.worktreeId)) return;
    if (
      isPipelineEditorTurnTarget(sel.projectId, sel.worktreeId) &&
      isScopeRevisionedLive(state, sel.projectId, sel.worktreeId)
    ) {
      const tab = state.worktreeChats[key]?.tabs.find(({ id }) => id === tabId);
      if (!tab || (tab.pinned === true) === pinned) return;
      void dispatchWorkflowTabChange(get, sel, {
        type: 'chat.patch_tab_settings',
        tabId,
        patch: { pinned },
      }).catch((error: unknown) => {
        reportClientAppError(error, { source: 'chat_tabs.pin_workflow' });
      });
      return;
    }
    let changed = false;
    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;
      const current = wc.tabs.find((tab) => tab.id === tabId);
      if (!current) return state;
      const currentPinned = current.pinned === true;
      if (currentPinned === pinned) return state;
      changed = true;

      const next = pinnedFirst(wc.tabs.filter((tab) => tab.id !== tabId));
      const updatedTab: ChatTab = pinned
        ? { ...current, pinned: true }
        : ((): ChatTab => {
            const copy: ChatTab = { ...current };
            delete copy.pinned;
            return copy;
          })();

      const insertIndex = next.filter((tab) => tab.pinned === true).length;
      next.splice(insertIndex, 0, updatedTab);

      const updated = { ...wc, tabs: next };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
    if (
      changed &&
      isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)
    ) {
      const orderedIds =
        get().worktreeChats[key]?.tabs.map((tab) => tab.id) ?? [];
      const scopeRevision = get().chatStateSync[key]?.revision;
      void (async (): Promise<void> => {
        let settingsRevision: number | undefined;
        const disposition = await get().dispatchChatCommand(
          sel,
          {
            type: 'chat.patch_tab_settings',
            tabId,
            patch: { pinned },
          },
          {
            ...(scopeRevision !== null && scopeRevision !== undefined
              ? { expectedRevision: scopeRevision }
              : {}),
            onResult: (result): void => {
              settingsRevision = result.revision;
            },
            failureNotice: TAB_ORDER_FAILURE_NOTICE,
          },
        );
        if (
          disposition === 'accepted' &&
          settingsRevision !== undefined &&
          orderedIds.length > 0
        ) {
          await get().dispatchChatCommand(
            sel,
            {
              type: 'chat.reorder_tabs',
              tabIds: orderedIds,
            },
            {
              expectedRevision: settingsRevision,
              failureNotice: TAB_ORDER_FAILURE_NOTICE,
            },
          );
        }
      })();
    }
  },

  renameTab: async (tabId, customTitle, target): Promise<boolean> => {
    const sel = target ?? get().selectedWorktree;
    if (!sel) return false;
    const normalized = normalizeChatCustomTitle(customTitle);
    if (normalized === undefined) return false;
    const key = worktreeKey(sel);
    const phase = get().chatStateSync[key]?.phase;
    if (
      blockedPersistenceKeys.has(key) ||
      (phase !== undefined && phase !== 'live')
    )
      return false;
    const current = get().worktreeChats[key]?.tabs.find((t) => t.id === tabId);
    if (!current || current.kind === 'file') return false;
    const previous = current.customTitle;
    if ((previous ?? null) === normalized) return true;

    const applyCustomTitle = (
      expected: string | undefined,
      value: string | undefined,
    ): void => {
      set((state) => {
        const wc = state.worktreeChats[key];
        if (!wc) return state;
        const index = wc.tabs.findIndex((t) => t.id === tabId);
        if (index === -1 || wc.tabs[index].customTitle !== expected) {
          return state;
        }
        const updatedTab: ChatTab = { ...wc.tabs[index] };
        if (value === undefined) delete updatedTab.customTitle;
        else updatedTab.customTitle = value;
        const tabs = wc.tabs.slice();
        tabs[index] = updatedTab;
        return {
          worktreeChats: { ...state.worktreeChats, [key]: { ...wc, tabs } },
        };
      });
    };

    const optimistic = normalized ?? undefined;
    applyCustomTitle(previous, optimistic);
    const scopeRevision = get().chatStateSync[key]?.revision;
    const disposition = await get().dispatchChatCommand(
      sel,
      {
        type: 'chat.patch_tab_settings',
        tabId,
        patch: { customTitle: normalized },
      },
      {
        ...(scopeRevision !== null && scopeRevision !== undefined
          ? { expectedRevision: scopeRevision }
          : {}),
        rollback: (): void => applyCustomTitle(optimistic, previous),
        failureNotice: { title: CHAT_RENAME_FAILED_TITLE, scope: 'worktree' },
      },
    );
    if (disposition !== 'accepted') {
      applyCustomTitle(optimistic, previous);
      refreshChatScopeRevisioned(sel.projectId, sel.worktreeId);
    }
    return disposition === 'accepted';
  },

  suppressWorktreePersistence: (projectId, worktreeId): void => {
    const key = `${projectId}/${worktreeId}`;
    blockedPersistenceKeys.add(key);
    loadingKeys.delete(key);
    scheduleIdleChatUnload();
  },

  resumeWorktreePersistence: (projectId, worktreeId): void => {
    blockedPersistenceKeys.delete(`${projectId}/${worktreeId}`);
    scheduleIdleChatUnload();
  },

  flushWorktreeTabs: async (projectId, worktreeId): Promise<void> => {
    await chatBackendFor({ projectId })
      .chat.flushScope({ projectId, worktreeId })
      .catch(ignoreUnavailable);
  },

  reloadWorktreeTabs: async (projectId, worktreeId): Promise<void> => {
    const key = `${projectId}/${worktreeId}`;
    clearWorktreeHydrationState(key);

    set((state) => {
      if (!state.worktreeChats[key]) return state;
      const nextChats = { ...state.worktreeChats };
      delete nextChats[key];
      return { worktreeChats: nextChats };
    });

    const selected = get().selectedWorktree;
    if (
      selected?.projectId === projectId &&
      selected.worktreeId === worktreeId
    ) {
      await get().loadTabs();
    }
    scheduleIdleChatUnload();
  },

  forkOpenTabsToWorktree: async ({
    projectId,
    sourceWorktreeId,
    destinationWorktreeId,
  }): Promise<ReadonlyMap<string, ForkedPanelTabBinding>> => {
    const destinationKey = `${projectId}/${destinationWorktreeId}`;
    const finishPendingFork = beginPendingWorktreeTabFork(
      projectId,
      destinationWorktreeId,
    );

    try {
      const { tabBindings } = await chatBackendFor({
        projectId,
      })
        .chat.forkOpenWorktreeTabs({
          projectId,
          sourceWorktreeId,
          destinationWorktreeId,
        })
        .catch((error: unknown) => {
          if (isCapabilityUnavailable(error)) return { tabBindings: {} };
          throw error;
        });
      const bindings = new Map<string, ForkedPanelTabBinding>(
        Object.entries(tabBindings),
      );
      if (bindings.size === 0) return bindings;

      await get().loadAllWorktreeTabs([
        { projectId, worktreeId: destinationWorktreeId },
      ]);

      const forkedFileTabIds = new Set(
        Array.from(bindings.values())
          .filter((binding) => binding.destinationFilePath !== undefined)
          .map((binding) => binding.destinationTabId),
      );
      if (forkedFileTabIds.size > 0) {
        set((state) => {
          const wc = state.worktreeChats[destinationKey];
          if (!wc) return state;
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [destinationKey]: {
                ...wc,
                tabs: wc.tabs.map((tab) =>
                  forkedFileTabIds.has(tab.id)
                    ? { ...tab, recheckAfterWorktreeSetup: true }
                    : tab,
                ),
              },
            },
          };
        });
      }

      const destinationState = get().worktreeChats[destinationKey];
      for (const tab of destinationState?.tabs ?? []) {
        if (tab.kind === 'file' || !tab.pluginSelections) continue;
        requestTabDiscovery({
          projectId,
          worktreeId: destinationWorktreeId,
          chatId: tab.id,
          pluginSelections: tab.pluginSelections,
          providerType: resolveDiscoveryProviderType(tab),
        });
      }

      return bindings;
    } finally {
      finishPendingFork();
    }
  },

  migrateWorktreeTabsToAdhocWorkspace: async (response): Promise<void> => {
    const sourceKey = `${response.sourceWorkspaceId}/${response.sourceWorktreeId}`;
    const destKey = `${response.destinationWorkspaceId}/${response.destinationWorktreeId}`;

    const sourceChatState = get().worktreeChats[sourceKey];

    let copies: ChatAdhocMigratedCopy[] | undefined;
    try {
      ({ copies } = await localChatBackend().chat.adhocMigrateTabs({
        sourceWorkspaceId: response.sourceWorkspaceId,
        sourceWorktreeId: response.sourceWorktreeId,
        destinationWorkspaceId: response.destinationWorkspaceId,
        destinationWorktreeId: response.destinationWorktreeId,
        filePathRewrites: response.filePathRewrites,
        selectedRepoIdRewrites: response.selectedRepoIdRewrites,
        ...(response.sourceRootRepoIdRewrite
          ? { sourceRootRepoIdRewrite: response.sourceRootRepoIdRewrite }
          : {}),
      }));
    } catch (error: unknown) {
      // eslint-disable-next-line no-console
      console.warn(
        '[chat-adhoc-migrate] Failed to migrate tabs into the destination.',
        error,
      );
      throw error;
    }

    moveCombinedChatDrafts(copies ?? [], response.filePathRewrites, destKey);
    set((state) => {
      const nextChats = { ...state.worktreeChats };
      delete nextChats[sourceKey];

      const nextUnread = state.unreadWorktreeKeys.has(sourceKey)
        ? new Set(
            Array.from(state.unreadWorktreeKeys).filter(
              (entry) => entry !== sourceKey,
            ),
          )
        : state.unreadWorktreeKeys;

      const nextDrafts = { ...state.tabDrafts };
      const nextPendingSelections = { ...state.pendingEditorSelections };
      for (const tab of sourceChatState?.tabs ?? []) {
        delete nextDrafts[tab.id];
        delete nextPendingSelections[tab.id];
      }

      const nextDefaults = { ...state.worktreeDefaultPlugins };
      delete nextDefaults[sourceKey];

      const nextQuestions = { ...state.pendingQuestions };
      for (const [id, pending] of Object.entries(nextQuestions)) {
        if (
          pending.projectId === response.sourceWorkspaceId &&
          pending.worktreeId === response.sourceWorktreeId
        ) {
          delete nextQuestions[id];
        }
      }

      const nextPlanExits = { ...state.pendingPlanExits };
      for (const [id, pending] of Object.entries(nextPlanExits)) {
        if (
          pending.projectId === response.sourceWorkspaceId &&
          pending.worktreeId === response.sourceWorktreeId
        ) {
          delete nextPlanExits[id];
        }
      }

      const nextApprovals = { ...state.pendingApprovals };
      for (const [id, pending] of Object.entries(nextApprovals)) {
        if (
          pending.projectId === response.sourceWorkspaceId &&
          pending.worktreeId === response.sourceWorktreeId
        ) {
          delete nextApprovals[id];
        }
      }

      const previouslySelectedSource =
        state.selectedWorktree?.projectId === response.sourceWorkspaceId &&
        state.selectedWorktree?.worktreeId === response.sourceWorktreeId;
      const nextSelected = previouslySelectedSource
        ? {
            projectId: response.destinationWorkspaceId,
            worktreeId: response.destinationWorktreeId,
          }
        : state.selectedWorktree;

      return {
        worktreeChats: nextChats,
        unreadWorktreeKeys: nextUnread,
        tabDrafts: nextDrafts,
        pendingEditorSelections: nextPendingSelections,
        worktreeDefaultPlugins: nextDefaults,
        pendingQuestions: nextQuestions,
        pendingPlanExits: nextPlanExits,
        pendingApprovals: nextApprovals,
        selectedWorktree: nextSelected,
      };
    });

    get().releaseChatScopeRevisioned(
      response.sourceWorkspaceId,
      response.sourceWorktreeId,
    );
    clearWorktreeHydrationState(sourceKey);

    const selected = get().selectedWorktree;
    if (
      selected?.projectId === response.destinationWorkspaceId &&
      selected.worktreeId === response.destinationWorktreeId
    ) {
      await get().loadTabs();
    } else if (get().worktreeChats[destKey]) {
      await get().loadAllWorktreeTabs([
        {
          projectId: response.destinationWorkspaceId,
          worktreeId: response.destinationWorktreeId,
        },
      ]);
    }
  },

  cleanupWorktree: (projectId, worktreeId): void => {
    const key = `${projectId}/${worktreeId}`;
    useOllamaConnectionBannerStore
      .getState()
      .clearWorktree(projectId, worktreeId);
    useActivityStore.getState().cleanupWorktree(projectId, worktreeId);

    useFileListStore.getState().invalidate(projectId, worktreeId);

    cancelDelayedUnreadChatNotificationsForWorktree(projectId, worktreeId);

    get().releaseChatScopeRevisioned(projectId, worktreeId);
    set((state) => removeWorktreeRuntimeState(state, projectId, worktreeId));

    blockedPersistenceKeys.delete(key);
    clearWorktreeHydrationState(key);
    scheduleIdleChatUnload();
  },

  insertClonedStandaloneTab: async (
    workspaceId,
    entryId,
    tab,
    makeActive = true,
    replaceActiveEmpty = false,
  ): Promise<void> => {
    const key = `${workspaceId}/${entryId}`;

    await waitForWorktreeHydration(key);

    set((state) => {
      const wc = state.worktreeChats[key];
      if (wc?.tabs.some((candidate) => candidate.id === tab.id)) {
        return makeActive && wc.activeTabId !== tab.id
          ? {
              worktreeChats: {
                ...state.worktreeChats,
                [key]: { ...wc, activeTabId: tab.id },
              },
            }
          : state;
      }
      const activeTab = wc?.tabs.find(
        (candidate) => candidate.id === wc.activeTabId,
      );
      const shouldReplaceActive =
        replaceActiveEmpty && isPristineChatTab(activeTab, state);
      const updated: WorktreeChatState = wc
        ? {
            tabs: shouldReplaceActive
              ? wc.tabs.map((candidate) =>
                  candidate.id === activeTab.id ? tab : candidate,
                )
              : [...wc.tabs, tab],
            activeTabId: makeActive ? tab.id : wc.activeTabId,
          }
        : { tabs: [tab], activeTabId: tab.id };
      if (!wc) {
        hydratedKeys.add(key);
      }
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
  },
});
