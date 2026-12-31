import { queuedDraftOptions } from '../local-refusal';
import { keepDequeuedTerminalPrompt } from '../kept-terminal-prompts';
import { ownsLocalSend } from '../local-send-owner';
import {
  readBotQuietTurnStamp,
  readBotSilentTurnStamp,
} from '@canopy/agent-transcript/lib/bot-silence';
import { CANOPY_SESSION_RESTART_EVENT_TYPE } from '@canopy/agent-transcript/types';
import { activeChatSelection } from '../active-chat-selection';
import { isAgentDelegationTranscript } from '@canopy/protocol/delegation';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isBotChatSeen } from '@/lib/bots/bot-chat-seen';
import { isPlanProposal } from '@canopy/desktop-shared/plan-review';
import { useDelegationTranscriptStore } from '../../delegationTranscriptStore';
import {
  restoreDispatchedQueueRow,
  withdrawQueuedSends,
} from '../optimistic-presentation';
import {
  canReceiveWorktreeChatActivity,
  isReadOnlyAppAdvisorMirrorTarget,
  isSyntheticChatTarget,
} from '../surface';
import {
  ensureHydratedAndReplayPendingEvents,
  discardPendingHookPlaceholder,
  hydratedKeys,
  queuePendingHydrationEvent,
  recordWorktreeChatTouch,
  scheduleIdleChatUnload,
} from '../hydration';
import { isTurnDiffEventData, turnDiffsMatch } from '../turn-diffs';
import { pairedReadFence } from '../paired-computer/account-generation';
import { mintFenceTokenFor } from '../paired-computer/dispatch-fence';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import {
  chatRuntimeStatusToTabStatus,
  createSendingLease,
  latestChatActivityAt,
} from '../canonical-changes';
import {
  installRuntimeDivergenceDetector,
  tagStatusWrite,
} from '../runtime-divergence';
import {
  canonicalTurnStateFor,
  confirmCanonicalTurn,
  type CanonicalTurnState,
} from '../turn-confirmation';
import { refreshQueuedHookStatus } from './approvals';
import { hasPendingPlanMutation } from './plan';
import { scheduleSendingLeaseExpiry } from './messaging';
import { getEffectiveClaudeChatInterfaceMode } from '@/lib/claude-tui-chats';
import {
  applyTurnDiffEventToWorktree,
  dispatchActivityEvent,
  shouldReconcileBackgroundProcessesAfterTurn,
} from '../activity-dispatch';
import { scheduleStreamingVerification } from '../persistence';
import {
  isScopeRevisionedLive,
  persistUnreadWhenScopeLive,
} from './revisioned';
import {
  showCompletionNotice,
  takeCompletionNotice,
} from '../held-completion-notices';
import {
  selectChildToolLiveness,
  useLiveBackgroundTaskStore,
} from '../../liveBackgroundTaskStore';
import { useProjectsStore } from '../../projectsStore';
import { useAppAdvisorWatchersStore } from '../../appAdvisorWatchersStore';
import { usePipelineRunsStore } from '../../pipelineRunsStore';
import {
  projectAgentArtifacts,
  selectWatchedCarryReceipts,
} from '@/components/chat/agent-artifact-projection';
import { isRecord } from '../utils';
import { reconcileProvisionalTerminalFirstSend } from '../provisional-first-send';
import {
  CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
  GLOBAL_INSTRUCTIONS_SNAPSHOT_EVENT_TYPE,
  type AgentProviderType,
  type ChatEvent,
  type ChatRuntimeState,
  getProviderForModel,
  isAiCreditsRoutingStatusEventData,
  isSetAutoArchiveRequestedEventData,
  isTerminalBackedInterfaceMode,
  OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE,
  SET_AUTO_ARCHIVE_REQUESTED_EVENT_TYPE,
} from '@canopy/desktop-shared/types';
import {
  appendUniqueMessages,
  dropReplayedExistingPrefix,
  isClaudeTerminalTranscriptSyncEventData,
  normalizeFingerprintText,
  omitTurnTimerBlocks,
} from '../transcript-dedupe';
import { isInternalDeferredToolsReloadInterruption } from '../deferred-tool-reload';
import {
  getEventTurnUserMessageId,
  getLastCompletedTurnDuration,
  hasAssistantMessageAfterLastUser,
  hasSessionRestartAfterLastUser,
  hasExplicitSessionExpirySignal,
  isForcedQueuedMessageCleanupTerminal,
  isNewResponseTurnEventData,
  isStaleTurnEvent,
  isTurnPreludeEvent,
  isUserCancellationTerminal,
  shouldIgnoreForcedQueuedMessageCleanupTerminal,
  shouldSuppressImplicitStaleSessionDetection,
} from '../turn-events';

import {
  clearRecordedUnreadChatAgentResponsePreview,
  getAppAdvisorMirrorProviderType,
  getRecordedUnreadChatAgentResponsePreview,
  getUnreadChatAgentResponsePreview,
  recordAppAdvisorMirrorProviderType,
  recordUnreadChatAgentResponsePreview,
  resolveResultNotificationProviderType,
} from '../unread-previews';
import {
  firstUserTextFromMessages,
  getRecoverableLastUserMessage,
} from '../messages';
import {
  chatTabHasConversationContent,
  clearUsageLimitBannerForDispatchedUserMessage,
  firstMessageTitlePatch,
  isPristineChatTab,
  shouldGenerateTitleFromFirstMessage,
} from '../tab-utils';
import {
  type ChatTab,
  type QueuedChatMessage,
  type StreamingTabVerificationResult,
  type WorktreeChatState,
} from '../types';
import {
  saveKeptHookTab,
  scheduleTaskBranchNamingFromInitialInput,
} from '../tab-lifecycle';
import {
  clearUnreadOnResumedTurn,
  getVisibleWorktreeKey,
  maybeFireChatActivityNotification,
  maybeShowUnreadChatToast,
  reinstateStaleSessionOnAgentResponse,
  tabHasReviewAttention,
  tabsStillNeedAttention,
  type UnreadChatToastOptions,
} from '../notifications';
import { useActivityStore } from '../../activityStore';
import { consumePendingSystemInstructionsFromTab } from '../plan-utils';
import {
  applyAppAdvisorMirrorNavEvent,
  applyTabEvent,
  clearForcedQueueFields,
  clearTerminalFields,
  closeOpenToolUseBlocks,
  closeOpenTurnTimers,
  createAppAdvisorMirrorTab,
} from '../event-transforms';
import {
  clearPendingPlanExitForChat,
  hasPendingTrackedPlanReview,
  retiresSupersededPlanExit,
  triggerPlanDetectionScan,
} from '../plan-utils';
import { isVisiblePlanExploreChat } from '../plan-explore-registry';
import { queuedSendAttachments } from '../attachments';
import { isVisibleCodeReviewChat } from '../code-review-registry';
import { useGitHubStore } from '../../githubStore';
import {
  isRefusedBeforeStartErrorData,
  shouldDetectStaleSessionResume,
  staleSessionTabPatch,
} from '../stale-session-detection';
import {
  composerRecoveryKey,
  composerRecoveryStore,
} from '../../composerRecoveryStore';
import {
  applyQueuedHookPlaceholderTabSettings,
  fromPersistedTab,
  keepUnsentAttachments,
  relabelFileTabs,
} from '../persisted-tabs';
import {
  changedQueuedRow,
  hostQueueViewsToQueuedMessages,
  preserveHostQueueSummaryForTab,
  preserveHostQueueMirror,
  withHostQueueSummary,
} from '../queue-mirror';
import {
  requestTabDiscovery,
  resolveDiscoveryProviderType,
} from '../discovery';
import {
  hasPendingPromptForLiveTab,
  shouldPreserveRecentStreamingActivity,
  shouldPreserveStreamingOnRestore,
} from '../session-restore';
import type { StateCreator } from 'zustand';
import type { ChatState, ChatEventsSlice } from '../state';
import { useOllamaConnectionBannerStore } from '../../ollamaConnectionBannerStore';
import { getHarnessConnectionProvider } from '@/components/chat/chatConnectionErrors';
import { claudeResultErrorMessage } from '@canopy/agent-transcript';
import { invalidateClaudeAuthStatusCache } from '@/hooks/useClaudeAuthStatus';
import { invalidateCodexAuthStatusCache } from '@/hooks/useCodexAuthStatus';
import { useNavigationStore } from '../../navigationStore';
import { chatStoreApi } from '../store-ref';
import { parseOrgMemoryUsedEvent } from '../memory';
import { isCoworkChatTarget } from '@/lib/cowork';
import { chatBackendFor } from '../backend';

const pendingCodexCompletionResults = new Set<string>();

function keepOpenEdit(previous: ChatTab, next: ChatTab): ChatTab {
  const index = previous.editingQueuedMessageIndex;
  if (index === undefined) return next;
  const edited = previous.queuedMessages[index];
  const editing = edited ? next.queuedMessages.indexOf(edited) : -1;
  return {
    ...next,
    editingQueuedMessageIndex: editing < 0 ? undefined : editing,
    editingQueuedMessageFocusAllowed:
      editing < 0 ? undefined : previous.editingQueuedMessageFocusAllowed,
  };
}

function withoutQueuedHook(
  tab: ChatTab,
  queuedMessages: QueuedChatMessage[],
): ChatTab {
  return {
    ...keepOpenEdit(tab, { ...tab, queuedMessages }),
    queuedMessages: queuedMessages.map((row) =>
      changedQueuedRow(row, { leftByCancelledHook: true }),
    ),
    queuedHookPlaceholder: undefined,
    queuedHookInfo: undefined,
    ...(tab.interfaceMode === 'claude-code'
      ? { interfaceMode: undefined }
      : {}),
  };
}

const AUTH_FAILURE_INVALIDATE_COOLDOWN_MS = 60_000;
const lastAuthFailureInvalidateAtMs = new Map<'claude' | 'codex', number>();

function invalidateAuthStatusAfterFailure(provider: 'claude' | 'codex'): void {
  const now = Date.now();
  const last = lastAuthFailureInvalidateAtMs.get(provider);
  if (last !== undefined && now - last < AUTH_FAILURE_INVALIDATE_COOLDOWN_MS)
    return;
  lastAuthFailureInvalidateAtMs.set(provider, now);
  if (provider === 'claude') invalidateClaudeAuthStatusCache();
  else invalidateCodexAuthStatusCache();
}

function installRuntimeDivergenceDetectorSafely(): void {
  try {
    installRuntimeDivergenceDetector();
  } catch {}
}

function isClaudeTerminalModeTab(tab: ChatTab): boolean {
  return (
    tab.claudeTerminal !== undefined ||
    isTerminalBackedInterfaceMode(
      getEffectiveClaudeChatInterfaceMode(tab.interfaceMode),
    )
  );
}

interface CanonicalVerification {
  key: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  runtime: ChatRuntimeState | undefined;
  state: CanonicalTurnState;
}

const externallyPersistedTabRecoveries = new Map<string, ChatEvent[]>();

registerPairedTeardown('chat event recoveries', (drops) => {
  for (const key of externallyPersistedTabRecoveries.keys())
    if (drops(key)) externallyPersistedTabRecoveries.delete(key);
});

function externalChatRecoveryKey(event: ChatEvent): string {
  return `${event.projectId}/${event.worktreeId}/${event.chatId}`;
}

function recoverExternallyPersistedChatTab(event: ChatEvent): void {
  const recoveryKey = externalChatRecoveryKey(event);
  const pending = externallyPersistedTabRecoveries.get(recoveryKey);
  if (pending) {
    pending.push(event);
    return;
  }
  externallyPersistedTabRecoveries.set(recoveryKey, [event]);

  void (async (): Promise<void> => {
    if (!canReceiveWorktreeChatActivity(event.projectId, event.worktreeId)) {
      await useProjectsStore.getState().loadProjects({ silent: true });
    }
    if (!canReceiveWorktreeChatActivity(event.projectId, event.worktreeId)) {
      return;
    }

    const worktreeKey = `${event.projectId}/${event.worktreeId}`;
    if (
      !hydratedKeys.has(worktreeKey) ||
      !chatStoreApi().getState().worktreeChats[worktreeKey]
    ) {
      const queued = externallyPersistedTabRecoveries.get(recoveryKey) ?? [];
      externallyPersistedTabRecoveries.delete(recoveryKey);
      for (const queuedEvent of queued) {
        queuePendingHydrationEvent(worktreeKey, {
          kind: 'chat',
          event: queuedEvent,
        });
      }
      ensureHydratedAndReplayPendingEvents(event.projectId, event.worktreeId);
      return;
    }

    const fence = mintFenceTokenFor(event.projectId);
    const readFence = pairedReadFence();
    const persisted = await chatBackendFor(event).chat.loadTabs({
      projectId: event.projectId,
      worktreeId: event.worktreeId,
    });
    if (
      fence !== undefined &&
      (!fence.isCurrent() || pairedReadFence() !== readFence)
    )
      return;
    const persistedTab = persisted.tabs.find(
      (candidate) => candidate.id === event.chatId,
    );
    if (!persistedTab) {
      return;
    }

    chatStoreApi().setState((state) => {
      const worktreeChat = state.worktreeChats[worktreeKey];
      if (!worktreeChat) return state;
      const existingIndex = worktreeChat.tabs.findIndex(
        (candidate) => candidate.id === event.chatId,
      );
      const recoveredTab = fromPersistedTab(persistedTab);
      const tabs =
        existingIndex >= 0
          ? worktreeChat.tabs.map((candidate, index) =>
              index === existingIndex ? recoveredTab : candidate,
            )
          : [...worktreeChat.tabs, recoveredTab];
      return {
        worktreeChats: {
          ...state.worktreeChats,
          [worktreeKey]: {
            ...worktreeChat,
            tabs,
            activeTabId: event.chatId,
          },
        },
      };
    });

    const queued = externallyPersistedTabRecoveries.get(recoveryKey) ?? [];
    externallyPersistedTabRecoveries.delete(recoveryKey);
    for (const queuedEvent of queued) {
      chatStoreApi().getState().handleChatEvent(queuedEvent);
    }
  })()
    .catch(() => {})
    .finally(() => {
      externallyPersistedTabRecoveries.delete(recoveryKey);
    });
}

export const createEventsSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatEventsSlice
> = (set, get) => ({
  handleChatQueueUpdated: (event): void => {
    installRuntimeDivergenceDetectorSafely();
    const key = `${event.projectId}/${event.worktreeId}`;
    if (!get().worktreeChats[key] && !hydratedKeys.has(key)) {
      queuePendingHydrationEvent(key, { kind: 'chat-queue', event });
      ensureHydratedAndReplayPendingEvents(event.projectId, event.worktreeId);
      return;
    }
    set((state) => {
      const worktreeChat = state.worktreeChats[key];
      if (!worktreeChat) return state;
      const tabs = worktreeChat.tabs.map((tab) => {
        if (tab.id !== event.chatId) return tab;
        const editingEntryId =
          tab.editingQueuedMessageIndex === undefined
            ? undefined
            : tab.queuedMessages[tab.editingQueuedMessageIndex]
                ?.hostQueueEntryId;
        const localRows = tab.queuedMessages.filter(
          (message) => message.hostQueueEntryId === undefined,
        );
        const mirroredRows = hostQueueViewsToQueuedMessages(event.queue);
        const canonicalIds =
          state.runtimeByChatId[tab.id]?.queuedMessageIds ?? [];
        const awaitingCanonical = tab.queuedMessages.filter(
          (row) =>
            row.hostQueueEntryId &&
            canonicalIds.includes(row.hostQueueEntryId) &&
            !mirroredRows.some(
              (next) => next.hostQueueEntryId === row.hostQueueEntryId,
            ),
        );
        const queuedMessages = [
          ...localRows,
          ...mirroredRows,
          ...awaitingCanonical,
        ];
        tab = withdrawQueuedSends(
          restoreDispatchedQueueRow(tab, mirroredRows),
          mirroredRows,
        );
        const editingQueuedMessageIndex = editingEntryId
          ? queuedMessages.findIndex(
              (message) => message.hostQueueEntryId === editingEntryId,
            )
          : -1;
        const updatedTab = withHostQueueSummary(
          {
            ...tab,
            queuedMessages,
          },
          event,
        );
        if (editingQueuedMessageIndex >= 0) {
          return { ...updatedTab, editingQueuedMessageIndex };
        }
        delete updatedTab.editingQueuedMessageIndex;
        return updatedTab;
      });
      return {
        worktreeChats: {
          ...state.worktreeChats,
          [key]: { ...worktreeChat, tabs },
        },
      };
    });
  },

  handleChatEvent: (event): void => {
    installRuntimeDivergenceDetectorSafely();
    const key = `${event.projectId}/${event.worktreeId}`;
    const rawData = event.data;
    if (
      isRecord(rawData) &&
      rawData.type === 'canopy_delegation' &&
      isAgentDelegationTranscript(rawData.delegation)
    )
      useDelegationTranscriptStore
        .getState()
        .applyLive(event, rawData.delegation);
    const revisionedLive = isScopeRevisionedLive(
      get(),
      event.projectId,
      event.worktreeId,
    );
    const revisionedScopeKnown = get().chatStateSync[key] !== undefined;
    const isPresentationBoundaryEvent =
      isRecord(rawData) &&
      (rawData.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE ||
        rawData.type === GLOBAL_INSTRUCTIONS_SNAPSHOT_EVENT_TYPE ||
        rawData.type === 'claude_terminal_transcript_sync' ||
        rawData.type === SET_AUTO_ARCHIVE_REQUESTED_EVENT_TYPE ||
        rawData.type === 'result' ||
        rawData.type === 'error' ||
        (rawData.type === 'codex' &&
          isRecord(rawData.event) &&
          ['turn.completed', 'turn.failed', 'error'].includes(
            String(rawData.event.type),
          )));
    if (revisionedLive && !isPresentationBoundaryEvent) {
      if (!canReceiveWorktreeChatActivity(event.projectId, event.worktreeId)) {
        return;
      }
      if (isTurnDiffEventData(rawData)) {
        set((state) => {
          const scope = state.worktreeChats[key];
          const updated =
            scope && applyTurnDiffEventToWorktree(scope, event.chatId, rawData);
          return updated
            ? { worktreeChats: { ...state.worktreeChats, [key]: updated } }
            : state;
        });
        if (rawData.files.length > 0 && !isPairedComputerId(event.projectId)) {
          useProjectsStore
            .getState()
            .fastRefreshWorktreeDiffStats(event.projectId, event.worktreeId);
        }
        return;
      }
      if (isAiCreditsRoutingStatusEventData(rawData)) {
        const accountProxyRouted = rawData.accountProxyRouted === true;
        set((state) => {
          const worktreeChat = state.worktreeChats[key];
          const index =
            worktreeChat?.tabs.findIndex((tab) => tab.id === event.chatId) ??
            -1;
          const tab = index >= 0 ? worktreeChat?.tabs[index] : undefined;
          if (!worktreeChat || !tab) return state;
          if (tab.accountProxyRouted === accountProxyRouted) return state;
          const tabs = [...worktreeChat.tabs];
          tabs[index] = { ...tab, accountProxyRouted };
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: { ...worktreeChat, tabs },
            },
          };
        });
        return;
      }
      if (
        isRecord(rawData) &&
        rawData.type === CANOPY_SESSION_RESTART_EVENT_TYPE
      ) {
        set((state) => {
          const scope = state.worktreeChats[key];
          const current = scope?.tabs.find(({ id }) => id === event.chatId);
          if (
            !scope ||
            current?.lastTurnWasResumeAttempt === undefined ||
            isStaleTurnEvent(current, rawData)
          )
            return state;
          const tabs = scope.tabs.map((tab) =>
            tab === current
              ? { ...tab, lastTurnWasResumeAttempt: undefined }
              : tab,
          );
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: { ...scope, tabs },
            },
          };
        });
      }
      if (isRecord(rawData)) {
        const tab = get().worktreeChats[key]?.tabs.find(
          (entry) => entry.id === event.chatId,
        );
        if (tab?.transcriptStale) {
          recordUnreadChatAgentResponsePreview(
            event.projectId,
            event.worktreeId,
            event.chatId,
            rawData,
            true,
          );
        }
        dispatchActivityEvent(
          event.projectId,
          event.worktreeId,
          event.chatId,
          rawData,
        );
      }
      return;
    }
    const chatId = event.chatId;
    const recoveryKey = externalChatRecoveryKey(event);
    const activeRecovery = externallyPersistedTabRecoveries.get(recoveryKey);
    if (activeRecovery) {
      activeRecovery.push(event);
      return;
    }
    if (!canReceiveWorktreeChatActivity(event.projectId, event.worktreeId)) {
      if (isRecord(rawData) && rawData.type === 'canopy_user_prompt') {
        recoverExternallyPersistedChatTab(event);
      }
      return;
    }

    recordWorktreeChatTouch(key);

    if (isTurnDiffEventData(rawData)) {
      if (!get().worktreeChats[key]) {
        queuePendingHydrationEvent(key, { kind: 'chat', event });
        ensureHydratedAndReplayPendingEvents(event.projectId, event.worktreeId);
        return;
      }
      set((state) => {
        const wc = state.worktreeChats[key];
        if (!wc) return state;
        const updated = applyTurnDiffEventToWorktree(wc, chatId, rawData);
        if (!updated) return state;
        return {
          worktreeChats: { ...state.worktreeChats, [key]: updated },
        };
      });
      if (rawData.files.length > 0 && !isPairedComputerId(event.projectId)) {
        useProjectsStore
          .getState()
          .fastRefreshWorktreeDiffStats(event.projectId, event.worktreeId);
      }
      return;
    }

    const data = isRecord(rawData) ? rawData : {};
    const presentationTab = get().worktreeChats[key]?.tabs.find(
      (tab) => tab.id === chatId,
    );
    const presentationTargetKey = `${key}/${chatId}`;
    const isTerminalResult =
      data.type === 'result' && data.canopy_session_continues !== true;
    const isCancellationResult =
      isTerminalResult && isUserCancellationTerminal(data);
    const codexEvent =
      data.type === 'codex' && isRecord(data.event) ? data.event : null;
    const isRootCodexCompletion =
      codexEvent?.type === 'turn.completed' &&
      (codexEvent.thread_id === undefined ||
        codexEvent.thread_id === presentationTab?.sdkSessionId);
    const isSuccessfulRootCodexCompletion =
      isRootCodexCompletion && codexEvent.status === 'completed';
    if (
      data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE ||
      codexEvent?.type === 'turn.started'
    ) {
      pendingCodexCompletionResults.delete(presentationTargetKey);
    }
    if (isSuccessfulRootCodexCompletion) {
      pendingCodexCompletionResults.add(presentationTargetKey);
    }
    const suppressDuplicateCodexResult =
      isTerminalResult &&
      pendingCodexCompletionResults.delete(presentationTargetKey);
    const isCompletedPresentationBoundary =
      isSuccessfulRootCodexCompletion ||
      (isTerminalResult &&
        !isCancellationResult &&
        !suppressDuplicateCodexResult);
    const isUnreadBoundary =
      isCompletedPresentationBoundary &&
      readBotSilentTurnStamp(data) === null &&
      readBotQuietTurnStamp(data) === null;
    const memoryUsed = parseOrgMemoryUsedEvent(data);
    if (memoryUsed) {
      if (!get().worktreeChats[key]) {
        queuePendingHydrationEvent(key, { kind: 'chat', event });
        ensureHydratedAndReplayPendingEvents(event.projectId, event.worktreeId);
        return;
      }
      set((state) => {
        const wc = state.worktreeChats[key];
        if (!wc) return state;
        let changed = false;
        const tabs = wc.tabs.map((tab) => {
          if (tab.id !== chatId || memoryUsed.localChatId !== chatId) {
            return tab;
          }
          changed = true;
          return {
            ...tab,
            memoryByMessageId: {
              ...tab.memoryByMessageId,
              [memoryUsed.localMessageId]: {
                ...(memoryUsed.organizationExternalId
                  ? {
                      organizationExternalId: memoryUsed.organizationExternalId,
                    }
                  : {}),
                ...(memoryUsed.searchId
                  ? { searchId: memoryUsed.searchId }
                  : {}),
                facts: memoryUsed.facts,
              },
            },
          };
        });
        if (!changed) return state;
        const updated = { ...wc, tabs };
        return {
          worktreeChats: { ...state.worktreeChats, [key]: updated },
        };
      });
      return;
    }
    if (isSetAutoArchiveRequestedEventData(data)) {
      if (!get().worktreeChats[key]) {
        queuePendingHydrationEvent(key, { kind: 'chat', event });
        ensureHydratedAndReplayPendingEvents(event.projectId, event.worktreeId);
        return;
      }
      set((state) => {
        const wc = state.worktreeChats[key];
        if (!wc) return state;
        let changed = false;
        const tabs = wc.tabs.map((tab) => {
          if (tab.id !== chatId || tab.kind === 'file') return tab;
          const nextAutoArchive = data.enabled ? true : undefined;
          if (
            tab.autoArchive === nextAutoArchive &&
            tab.autoArchiveToggleVisible === true
          ) {
            return tab;
          }
          changed = true;
          return {
            ...tab,
            autoArchive: nextAutoArchive,
            autoArchiveToggleVisible: true,
          };
        });
        if (!changed) return state;
        const updated = { ...wc, tabs };
        return {
          worktreeChats: { ...state.worktreeChats, [key]: updated },
        };
      });
      return;
    }

    const currentTabForTurnEvent = get().worktreeChats[key]?.tabs.find(
      (tab) => tab.id === chatId,
    );
    if (
      !currentTabForTurnEvent &&
      hydratedKeys.has(key) &&
      data.type === 'canopy_user_prompt' &&
      !isSyntheticChatTarget(event.projectId, event.worktreeId)
    ) {
      recoverExternallyPersistedChatTab(event);
      return;
    }
    if (
      !currentTabForTurnEvent &&
      !hydratedKeys.has(key) &&
      !isSyntheticChatTarget(event.projectId, event.worktreeId)
    ) {
      queuePendingHydrationEvent(key, { kind: 'chat', event });
      ensureHydratedAndReplayPendingEvents(event.projectId, event.worktreeId);
      return;
    }
    if (
      data.type === GLOBAL_INSTRUCTIONS_SNAPSHOT_EVENT_TYPE &&
      typeof data.globalInstructionsSnapshot === 'string'
    ) {
      const globalInstructionsSnapshot = data.globalInstructionsSnapshot;
      set((state) => {
        const worktreeChat = state.worktreeChats[key];
        if (!worktreeChat) return state;
        let changed = false;
        const tabs = worktreeChat.tabs.map((tab) => {
          if (
            tab.id !== chatId ||
            tab.globalInstructionsSnapshot === globalInstructionsSnapshot
          ) {
            return tab;
          }
          changed = true;
          return {
            ...tab,
            globalInstructionsSnapshot,
          };
        });
        if (!changed) return state;
        const updated = { ...worktreeChat, tabs };
        return {
          worktreeChats: { ...state.worktreeChats, [key]: updated },
        };
      });
      if (revisionedLive) {
        void get().dispatchChatCommand(
          { projectId: event.projectId, worktreeId: event.worktreeId },
          {
            type: 'chat.patch_tab_settings',
            tabId: chatId,
            patch: { globalInstructionsSnapshot },
          },
          { quietIfUnavailable: true },
        );
      }
      return;
    }
    const isTerminalTranscriptSyncEvent =
      isClaudeTerminalTranscriptSyncEventData(data);
    if (
      currentTabForTurnEvent &&
      !isTerminalTranscriptSyncEvent &&
      !isTurnPreludeEvent(data) &&
      isStaleTurnEvent(currentTabForTurnEvent, data)
    ) {
      return;
    }

    if (data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE) {
      clearUsageLimitBannerForDispatchedUserMessage(
        event.projectId,
        event.worktreeId,
        chatId,
        set,
        { kind: 'turn_started', turnId: getEventTurnUserMessageId(data) },
      );
      const consumedInstructionIds = Array.isArray(
        data.canopy_consumed_pending_system_instruction_ids,
      )
        ? data.canopy_consumed_pending_system_instruction_ids.filter(
            (instructionId): instructionId is string =>
              typeof instructionId === 'string',
          )
        : [];
      if (consumedInstructionIds.length > 0) {
        set((state) => {
          const worktreeChat = state.worktreeChats[key];
          if (!worktreeChat) return state;
          let changed = false;
          const tabs = worktreeChat.tabs.map((tab) => {
            if (tab.id !== chatId) return tab;
            const updatedTab = consumePendingSystemInstructionsFromTab(
              tab,
              consumedInstructionIds,
            );
            changed = changed || updatedTab !== tab;
            return updatedTab;
          });
          if (!changed) return state;
          const updated = { ...worktreeChat, tabs };
          return {
            worktreeChats: { ...state.worktreeChats, [key]: updated },
          };
        });
      }
      return;
    }

    if (
      currentTabForTurnEvent &&
      data.type === 'error' &&
      data.error_code === OLLAMA_SERVER_UNAVAILABLE_ERROR_CODE &&
      data.provider === 'ollama'
    ) {
      useOllamaConnectionBannerStore.getState().showUnavailable({
        projectId: event.projectId,
        worktreeId: event.worktreeId,
        chatId,
      });
    }

    if (
      (data.type === 'error' ||
        (data.type === 'result' && data.is_error === true)) &&
      currentTabForTurnEvent?.aiCreditsRouted !== true &&
      currentTabForTurnEvent?.accountProxyRouted !== true
    ) {
      const failureText =
        data.type === 'result'
          ? claudeResultErrorMessage(data)
          : typeof data.error === 'string'
            ? data.error
            : typeof data.message === 'string'
              ? data.message
              : '';
      const authProvider = getHarnessConnectionProvider(failureText);
      if (authProvider !== null) invalidateAuthStatusAfterFailure(authProvider);
    }

    if (
      !currentTabForTurnEvent &&
      isNewResponseTurnEventData(data) &&
      get().archivedChats[key]?.some((summary) => summary.chatId === chatId)
    ) {
      void (async (): Promise<void> => {
        await get().unarchiveChatForNewResponse(
          event.projectId,
          event.worktreeId,
          chatId,
        );
        const restoredTab = get().worktreeChats[key]?.tabs.some(
          (tab) => tab.id === chatId,
        );
        if (restoredTab) {
          get().handleChatEvent(event);
        }
      })();
      return;
    }

    recordUnreadChatAgentResponsePreview(
      event.projectId,
      event.worktreeId,
      chatId,
      data,
      presentationTab?.transcriptStale === true,
    );

    if (isTerminalTranscriptSyncEvent) {
      if (!get().worktreeChats[key]) {
        queuePendingHydrationEvent(key, { kind: 'chat', event });
        ensureHydratedAndReplayPendingEvents(event.projectId, event.worktreeId);
        return;
      }
      const terminalBranchNamingText = firstUserTextFromMessages(data.messages);
      const currentTabForBranchNaming = get().worktreeChats[key]?.tabs.find(
        (tab) => tab.id === chatId,
      );
      const terminalBranchNamingRequest =
        terminalBranchNamingText &&
        currentTabForBranchNaming?.interfaceMode === 'claude-code' &&
        (!chatTabHasConversationContent(currentTabForBranchNaming) ||
          (revisionedLive &&
            shouldGenerateTitleFromFirstMessage(
              currentTabForBranchNaming.title,
            )))
          ? {
              text: terminalBranchNamingText,
              ...(currentTabForBranchNaming.selectedRepoId
                ? { selectedRepoId: currentTabForBranchNaming.selectedRepoId }
                : {}),
            }
          : undefined;
      set((state) => {
        const wc = state.worktreeChats[key];
        if (!wc) return state;
        let changed = false;
        const settingsSync = data.settingsSync;
        const tabs = wc.tabs.map((tab) => {
          if (tab.id !== chatId) {
            return tab;
          }
          const settingsPatch: Partial<
            Pick<ChatTab, 'model' | 'planMode' | 'providerType'>
          > = {
            ...(settingsSync?.model !== undefined &&
            settingsSync.model !== tab.model
              ? { model: settingsSync.model, providerType: 'claude' as const }
              : {}),
            ...(settingsSync?.planMode !== undefined &&
            settingsSync.planMode !== (tab.planMode ?? false)
              ? { planMode: settingsSync.planMode }
              : {}),
          };
          const hasSettingsPatch = Object.keys(settingsPatch).length > 0;
          const turnDiffPatch = data.turnDiffs;
          const hasTurnDiffPatch =
            turnDiffPatch !== undefined &&
            Object.entries(turnDiffPatch).some(
              ([userMessageId, turnDiff]) =>
                !turnDiffsMatch(tab.turnDiffs?.[userMessageId], turnDiff),
            );
          const rawIncomingMessages = tab.deferredToolsReload
            ? omitTurnTimerBlocks(data.messages)
            : data.messages;
          const pendingWatcherMessages = [
            ...(tab.pendingClaudeTerminalWatcherMessages ?? []),
          ];
          const existingMessageIds = new Set(
            tab.messages.map((message) => message.id),
          );
          const titlePatch =
            tab.messages.length === 0 || revisionedLive
              ? firstMessageTitlePatch(
                  tab,
                  firstUserTextFromMessages(data.messages) ?? '',
                )
              : null;
          const title = titlePatch?.title ?? tab.title;
          const retainedIncomingMessages =
            data.replayedFromStart === true
              ? dropReplayedExistingPrefix(tab.messages, rawIncomingMessages)
              : rawIncomingMessages.filter(
                  (message) => !existingMessageIds.has(message.id),
                );
          const matchedPendingWatcherIndexes = new Set<number>();
          const incomingMessages = retainedIncomingMessages.map((message) => {
            if (
              message.role !== 'user' ||
              pendingWatcherMessages.length === 0
            ) {
              return message;
            }
            const messageText = message.blocks.find(
              (block) => block.type === 'text',
            );
            if (!messageText || messageText.type !== 'text') return message;
            const normalizedText = normalizeFingerprintText(messageText.text);
            const pendingIndex = pendingWatcherMessages.findIndex(
              (pending, index) => {
                if (matchedPendingWatcherIndexes.has(index)) return false;
                const normalizedDisplayText = normalizeFingerprintText(
                  pending.text,
                );
                const normalizedSubmittedText = normalizeFingerprintText(
                  pending.submittedText ?? pending.text,
                );
                return (
                  normalizedText === normalizedSubmittedText ||
                  normalizedText === normalizedDisplayText ||
                  normalizedText.endsWith(` ${normalizedDisplayText}`)
                );
              },
            );
            if (pendingIndex < 0) return message;
            const pendingWatcher = pendingWatcherMessages[pendingIndex];
            if (!pendingWatcher) return message;
            matchedPendingWatcherIndexes.add(pendingIndex);
            return {
              ...message,
              watcherFired: pendingWatcher.watcherFired,
            };
          });
          const appended = appendUniqueMessages(tab.messages, incomingMessages);
          const reconciled = reconcileProvisionalTerminalFirstSend(
            appended === tab.messages ? tab : { ...tab, messages: appended },
            data.messages,
          );
          const messages = reconciled.messages;
          const newestIncomingUser =
            data.replayedFromStart === true
              ? undefined
              : [...incomingMessages]
                  .reverse()
                  .find(
                    (message) =>
                      message.role === 'user' &&
                      !tab.messages.some(
                        (current) => current.id === message.id,
                      ),
                  );
          const artifactCarry = newestIncomingUser
            ? selectWatchedCarryReceipts(
                projectAgentArtifacts(messages).chatInitiatedPipelineRuns,
                usePipelineRunsStore.getState().summaries,
                useAppAdvisorWatchersStore.getState().watchers,
                {
                  projectId: event.projectId,
                  worktreeId: event.worktreeId,
                  chatId,
                },
              )
            : [];
          if (
            reconciled === tab &&
            title === tab.title &&
            !hasSettingsPatch &&
            !hasTurnDiffPatch
          ) {
            return tab;
          }
          changed = true;
          return {
            ...reconciled,
            ...titlePatch,
            messages,
            ...(matchedPendingWatcherIndexes.size > 0
              ? {
                  pendingClaudeTerminalWatcherMessages:
                    pendingWatcherMessages.filter(
                      (_pending, index) =>
                        !matchedPendingWatcherIndexes.has(index),
                    ),
                }
              : {}),
            ...(newestIncomingUser && artifactCarry.length > 0
              ? {
                  agentArtifactCarryByTurn: {
                    ...(tab.agentArtifactCarryByTurn ?? {}),
                    [newestIncomingUser.id]: artifactCarry,
                  },
                }
              : {}),
            ...settingsPatch,
            ...(turnDiffPatch
              ? {
                  turnDiffs: {
                    ...tab.turnDiffs,
                    ...turnDiffPatch,
                  },
                }
              : {}),
          };
        });
        if (!changed) {
          return state;
        }
        const updated = { ...wc, tabs };
        return {
          worktreeChats: { ...state.worktreeChats, [key]: updated },
        };
      });
      if (terminalBranchNamingRequest) {
        scheduleTaskBranchNamingFromInitialInput(
          event.projectId,
          event.worktreeId,
          chatId,
          terminalBranchNamingRequest.text,
          terminalBranchNamingRequest.selectedRepoId,
        );
      }
      if (
        !isPairedComputerId(event.projectId) &&
        data.turnDiffs &&
        Object.values(data.turnDiffs).some((turnDiff) => turnDiff.files.length)
      ) {
        useProjectsStore
          .getState()
          .fastRefreshWorktreeDiffStats(event.projectId, event.worktreeId);
      }
      return;
    }

    const isTerminal =
      data.type === 'error' ||
      isTerminalResult ||
      isSuccessfulRootCodexCompletion;
    const isCancellationTerminal =
      isTerminal && isUserCancellationTerminal(data);

    if (isTerminal) {
      const reloadTab = get().worktreeChats[key]?.tabs.find(
        (candidate) => candidate.id === chatId,
      );
      if (
        reloadTab &&
        isInternalDeferredToolsReloadInterruption(reloadTab, data)
      ) {
        return;
      }
      if (reloadTab?.deferredToolsReload) {
        set((state) => {
          const wc = state.worktreeChats[key];
          if (!wc) return state;
          let changed = false;
          const tabs = wc.tabs.map((candidate) => {
            if (candidate.id !== chatId || !candidate.deferredToolsReload) {
              return candidate;
            }
            changed = true;
            const next = { ...candidate };
            delete next.deferredToolsReload;
            return next;
          });
          return changed
            ? {
                worktreeChats: {
                  ...state.worktreeChats,
                  [key]: { ...wc, tabs },
                },
              }
            : state;
        });
      }
    }

    if (isTerminal && isForcedQueuedMessageCleanupTerminal(data)) {
      let ignoredDuplicateForcedCancellation = false;
      set((state) => {
        const wc = state.worktreeChats[key];
        if (!wc) return state;

        const tab = wc.tabs.find((candidate) => candidate.id === chatId);
        if (
          !tab ||
          !shouldIgnoreForcedQueuedMessageCleanupTerminal(tab, data)
        ) {
          return state;
        }

        ignoredDuplicateForcedCancellation = true;
        const tabs = wc.tabs.map((candidate) =>
          candidate.id === chatId
            ? {
                ...candidate,
                ignoreNextCancellationTerminal: undefined,
              }
            : candidate,
        );
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: { ...wc, tabs },
          },
        };
      });
      if (ignoredDuplicateForcedCancellation) {
        return;
      }
    }

    let unreadToast: UnreadChatToastOptions | null = null;
    let resultCoveredByPlanReview = false;
    const osChatPings: UnreadChatToastOptions[] = [];
    const isReadOnlyAppAdvisorMirror = isReadOnlyAppAdvisorMirrorTarget(
      event.projectId,
      event.worktreeId,
    );
    if (!isReadOnlyAppAdvisorMirror && !get().worktreeChats[key]) {
      queuePendingHydrationEvent(key, { kind: 'chat', event });
      ensureHydratedAndReplayPendingEvents(event.projectId, event.worktreeId);
      return;
    }

    dispatchActivityEvent(event.projectId, event.worktreeId, chatId, data);
    if (shouldReconcileBackgroundProcessesAfterTurn(data)) {
      void useActivityStore
        .getState()
        .resolveBackgroundProcesses(event.projectId, event.worktreeId, [
          chatId,
        ]);
    }

    if (isReadOnlyAppAdvisorMirror) {
      recordAppAdvisorMirrorProviderType(
        event.projectId,
        event.worktreeId,
        chatId,
        data,
      );

      set((state) => {
        const wc: WorktreeChatState = state.worktreeChats[key] ?? {
          activeTabId: '',
          tabs: [],
        };

        const isResult = isUnreadBoundary;
        const replyInView = isBotChatSeen(event.projectId, event.worktreeId, {
          chatId,
          scope: wc,
        });

        const applyMirrorEvent = (tab: ChatTab): ChatTab => {
          let nextTab = applyAppAdvisorMirrorNavEvent(tab, data);
          nextTab = clearUnreadOnResumedTurn(nextTab, data);

          if (isResult) {
            const eventProviderType = resolveResultNotificationProviderType(
              tab,
              getAppAdvisorMirrorProviderType(
                event.projectId,
                event.worktreeId,
                chatId,
              ),
            );
            const shouldMarkUnread = !replyInView;
            const alreadyUnread = tab.unread === true;
            const agentResponsePreview =
              getRecordedUnreadChatAgentResponsePreview(
                event.projectId,
                event.worktreeId,
                chatId,
              );
            if (!shouldMarkUnread || alreadyUnread) {
              osChatPings.push({
                projectId: event.projectId,
                worktreeId: event.worktreeId,
                chatId,
                chatTitle: tab.title,
                reason: 'activity',
                failed: data.is_error === true,
                agentResponsePreview,
                providerType: eventProviderType,
                requireUnreadBeforeDelivery: alreadyUnread,
              });
            }
            if (shouldMarkUnread) {
              if (!alreadyUnread) {
                unreadToast = {
                  projectId: event.projectId,
                  worktreeId: event.worktreeId,
                  chatId,
                  chatTitle: tab.title,
                  reason: 'activity',
                  failed: data.is_error === true,
                  agentResponsePreview,
                  providerType: eventProviderType,
                  requireUnreadBeforeDelivery: true,
                };
              }
              nextTab = {
                ...nextTab,
                unread: true,
                attentionDismissedAt: undefined,
              };
            }
          }

          return nextTab;
        };

        let matchedTab = false;
        const updatedExistingTabs = wc.tabs.map((tab) => {
          if (tab.id !== chatId) return tab;
          matchedTab = true;
          return applyMirrorEvent(tab);
        });
        const updatedTabs = matchedTab
          ? updatedExistingTabs
          : [
              ...updatedExistingTabs,
              applyMirrorEvent(createAppAdvisorMirrorTab(chatId)),
            ];

        const tabsChanged =
          updatedTabs.length !== wc.tabs.length ||
          updatedTabs.some((tab, index) => tab !== wc.tabs[index]);

        let nextUnread = state.unreadWorktreeKeys;
        if (isResult && !replyInView) {
          if (!state.unreadWorktreeKeys.has(key)) {
            nextUnread = new Set(state.unreadWorktreeKeys);
            nextUnread.add(key);
          }
        } else if (
          !isResult &&
          isNewResponseTurnEventData(data) &&
          nextUnread.has(key) &&
          !tabsStillNeedAttention(updatedTabs)
        ) {
          nextUnread = new Set(nextUnread);
          nextUnread.delete(key);
        }

        if (!tabsChanged && nextUnread === state.unreadWorktreeKeys) {
          return state;
        }

        return {
          ...(tabsChanged
            ? {
                worktreeChats: {
                  ...state.worktreeChats,
                  [key]: { ...wc, tabs: updatedTabs },
                },
              }
            : {}),
          ...(nextUnread !== state.unreadWorktreeKeys
            ? { unreadWorktreeKeys: nextUnread }
            : {}),
        };
      });

      if (unreadToast) {
        maybeShowUnreadChatToast(unreadToast);
      }
      for (const ping of osChatPings) {
        maybeFireChatActivityNotification(ping);
      }
      if (data.type === 'result' && data.canopy_session_continues !== true) {
        clearRecordedUnreadChatAgentResponsePreview(
          event.projectId,
          event.worktreeId,
          chatId,
        );
      }

      if (isTerminal) {
        if (!isPairedComputerId(event.projectId)) {
          useProjectsStore
            .getState()
            .fastRefreshWorktreeDiffStats(event.projectId, event.worktreeId);
        }
        scheduleIdleChatUnload();
      }

      return;
    }

    let shouldPersistUnread = false;
    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;

      const isResult = isUnreadBoundary;

      const updatedTabs = wc.tabs.map((tab) => {
        if (tab.id !== chatId) return tab;
        const canonicalLastActivityAt = revisionedLive
          ? state.runtimeByChatId[chatId]?.lastActivityAt
          : undefined;
        const nextCanonicalLastActivityAt = latestChatActivityAt(
          tab.lastEventAt,
          canonicalLastActivityAt,
        );
        const applied = revisionedLive
          ? tab.lastEventAt !== nextCanonicalLastActivityAt
            ? { ...tab, lastEventAt: nextCanonicalLastActivityAt }
            : tab
          : applyTabEvent(tab, data);
        const hasVisiblePlanReviewAttention =
          (tab.attentionDismissedAt === undefined &&
            tabHasReviewAttention(tab)) ||
          (applied.attentionDismissedAt === undefined &&
            tabHasReviewAttention(applied));
        const stickyReview = hasPendingTrackedPlanReview(applied);
        const cleared = clearTerminalFields(applied, {
          isTerminal,
          stickyReview,
          planProposal: isPlanProposal(applied.pendingPlanExit),
        });
        const forcedQueueStateCleared = reinstateStaleSessionOnAgentResponse(
          clearForcedQueueFields(cleared, {
            isTerminal,
            isCancellationTerminal,
          }),
          data,
          { canonicalStatus: revisionedScopeKnown },
        );
        const resumedTurnUnreadCleared = clearUnreadOnResumedTurn(
          forcedQueueStateCleared,
          data,
        );
        const shouldClearCurrentTurnAutoArchive =
          isTerminal &&
          !isCompletedPresentationBoundary &&
          resumedTurnUnreadCleared.autoArchiveToggleVisible === true;
        const turnAutoArchiveControlCleared = isTerminal
          ? {
              ...resumedTurnUnreadCleared,
              ...(shouldClearCurrentTurnAutoArchive
                ? { autoArchive: undefined }
                : {}),
              autoArchiveToggleVisible: undefined,
            }
          : resumedTurnUnreadCleared;
        if (isResult) {
          const eventProviderType = resolveResultNotificationProviderType(tab);
          const visibleKey = getVisibleWorktreeKey(activeChatSelection(state));
          const isBotTarget = isBotProjectId(event.projectId);
          const activeChatHidden = state.hiddenChatTabIds.has(chatId);
          const planExploreActiveChatVisible =
            !isBotTarget &&
            isVisiblePlanExploreChat(event.projectId, event.worktreeId) &&
            wc.activeTabId === chatId &&
            !activeChatHidden;
          const codeReviewActiveChatVisible =
            !isBotTarget &&
            isVisibleCodeReviewChat(event.projectId, event.worktreeId) &&
            wc.activeTabId === chatId &&
            !activeChatHidden;
          const shouldMarkUnread = isBotTarget
            ? !isBotChatSeen(event.projectId, event.worktreeId, {
                chatId,
                scope: wc,
              })
            : !planExploreActiveChatVisible &&
              !codeReviewActiveChatVisible &&
              (wc.activeTabId !== chatId ||
                activeChatHidden ||
                key !== visibleKey);
          const alreadyUnread = tab.unread === true;
          const agentResponsePreview =
            getUnreadChatAgentResponsePreview(
              turnAutoArchiveControlCleared,
              event,
            ) ??
            getRecordedUnreadChatAgentResponsePreview(
              event.projectId,
              event.worktreeId,
              chatId,
            );
          if (!shouldMarkUnread || alreadyUnread) {
            osChatPings.push({
              projectId: event.projectId,
              worktreeId: event.worktreeId,
              chatId,
              chatTitle: tab.title,
              reason: 'activity',
              failed: data.is_error === true,
              agentResponsePreview,
              providerType: eventProviderType,
              requireUnreadBeforeDelivery: alreadyUnread,
            });
          }
          if (shouldMarkUnread) {
            if (hasVisiblePlanReviewAttention) {
              resultCoveredByPlanReview = true;
              return turnAutoArchiveControlCleared;
            }
            if (!alreadyUnread) {
              shouldPersistUnread = true;
              unreadToast = {
                projectId: event.projectId,
                worktreeId: event.worktreeId,
                chatId,
                chatTitle: tab.title,
                reason: 'activity',
                failed: data.is_error === true,
                agentResponsePreview,
                providerType: eventProviderType,
                requireUnreadBeforeDelivery: true,
                ...(tab.autoArchive === true
                  ? { openArchivedTranscript: true }
                  : {}),
              };
            } else if (tab.unreadMarkedManually === true) {
              shouldPersistUnread = true;
            }
            return {
              ...resumedTurnUnreadCleared,
              autoArchiveToggleVisible:
                turnAutoArchiveControlCleared.autoArchiveToggleVisible,
              unread: true,
              unreadMarkedManually: undefined,
              attentionDismissedAt: undefined,
            };
          }
        }
        return turnAutoArchiveControlCleared;
      });

      const tabsChanged =
        updatedTabs.length !== wc.tabs.length ||
        updatedTabs.some((tab, index) => tab !== wc.tabs[index]);
      const updated = tabsChanged ? { ...wc, tabs: updatedTabs } : wc;

      let nextPending = state.pendingPlanExits;
      if (isTerminal) {
        const filtered = { ...nextPending };
        let changed = false;
        for (const [id, pe] of Object.entries(filtered)) {
          if (pe.chatId === chatId) {
            delete filtered[id];
            changed = true;
          }
        }
        if (changed) nextPending = filtered;
      }

      const visibleKey = getVisibleWorktreeKey(activeChatSelection(state));
      const isBotTargetForKey = isBotProjectId(event.projectId);
      const planExploreActiveChatVisibleForKey =
        !isBotTargetForKey &&
        isVisiblePlanExploreChat(event.projectId, event.worktreeId) &&
        wc.activeTabId === chatId;
      const codeReviewActiveChatVisibleForKey =
        !isBotTargetForKey &&
        isVisibleCodeReviewChat(event.projectId, event.worktreeId) &&
        wc.activeTabId === chatId;
      const targetNotVisible = isBotTargetForKey
        ? !isBotChatSeen(event.projectId, event.worktreeId, {
            chatId,
            scope: wc,
          })
        : !planExploreActiveChatVisibleForKey &&
          !codeReviewActiveChatVisibleForKey &&
          key !== visibleKey;
      let nextUnread = state.unreadWorktreeKeys;
      if (isResult && targetNotVisible && !resultCoveredByPlanReview) {
        if (!state.unreadWorktreeKeys.has(key)) {
          nextUnread = new Set(state.unreadWorktreeKeys);
          nextUnread.add(key);
        }
      } else if (
        !isResult &&
        isNewResponseTurnEventData(data) &&
        nextUnread.has(key) &&
        !tabsStillNeedAttention(updated.tabs)
      ) {
        nextUnread = new Set(nextUnread);
        nextUnread.delete(key);
      }

      if (
        !tabsChanged &&
        nextPending === state.pendingPlanExits &&
        nextUnread === state.unreadWorktreeKeys
      ) {
        return state;
      }

      return {
        ...(tabsChanged
          ? { worktreeChats: { ...state.worktreeChats, [key]: updated } }
          : {}),
        ...(nextPending !== state.pendingPlanExits
          ? { pendingPlanExits: nextPending }
          : {}),
        ...(nextUnread !== state.unreadWorktreeKeys
          ? { unreadWorktreeKeys: nextUnread }
          : {}),
      };
    });

    if (revisionedLive && shouldPersistUnread) {
      void persistUnreadWhenScopeLive(
        event.projectId,
        event.worktreeId,
        chatId,
      );
    }

    const completionNotice = takeCompletionNotice(
      { projectId: event.projectId, worktreeId: event.worktreeId, chatId },
      { toast: unreadToast, pings: osChatPings },
    );
    if (completionNotice) showCompletionNotice(completionNotice);
    if (
      data.type === 'result' &&
      data.canopy_session_continues !== true &&
      !get().worktreeChats[key]?.tabs.find((tab) => tab.id === chatId)
        ?.transcriptStale
    ) {
      clearRecordedUnreadChatAgentResponsePreview(
        event.projectId,
        event.worktreeId,
        chatId,
      );
    }

    if (isTerminal) {
      if (!isPairedComputerId(event.projectId)) {
        useProjectsStore
          .getState()
          .fastRefreshWorktreeDiffStats(event.projectId, event.worktreeId);
        void useGitHubStore
          .getState()
          .requestKnownPrFastRefresh(event.projectId, event.worktreeId);
      }
      scheduleIdleChatUnload();
    }

    let updatedWc = get().worktreeChats[key];
    let updatedTab = updatedWc?.tabs.find((t) => t.id === chatId);

    const isCompletedResult = isCompletedPresentationBoundary;
    if (isCompletedResult && updatedTab) {
      triggerPlanDetectionScan(updatedTab, event.projectId, event.worktreeId);
    }

    const updatedTabProvider: AgentProviderType | undefined =
      updatedTab?.providerType ??
      (updatedTab?.model ? getProviderForModel(updatedTab.model) : undefined);
    const staleSessionInfo = updatedTab
      ? getRecoverableLastUserMessage(updatedTab.messages)
      : null;
    const suppressImplicitStaleSessionDetection =
      staleSessionInfo?.droppedMessageText && updatedTab
        ? shouldSuppressImplicitStaleSessionDetection(
            staleSessionInfo.droppedMessageText,
            updatedTab.discovery,
            { allowDollarTrigger: updatedTabProvider === 'codex' },
          )
        : false;
    const hasExplicitExpirySignal = hasExplicitSessionExpirySignal(data);

    const updatedTabMessages = updatedTab?.messages;
    const shouldDetectStaleSession =
      updatedTab !== undefined &&
      updatedTabMessages !== undefined &&
      shouldDetectStaleSessionResume({
        isTerminal,
        isCancellationTerminal,
        provider: updatedTabProvider,
        lastTurnWasResumeAttempt: hasSessionRestartAfterLastUser(
          updatedTabMessages,
        )
          ? false
          : updatedTab.lastTurnWasResumeAttempt,
        hasEmptyCompletionRecovery:
          updatedTab.emptyCompletionRecovery !== undefined,
        cancelRequestedByUser: updatedTab.cancelRequestedByUser,
        hasAssistantMessageAfterLastUser: () =>
          hasAssistantMessageAfterLastUser(updatedTabMessages),
        suppressImplicitDetection: suppressImplicitStaleSessionDetection,
        hasExplicitExpirySignal,
        lastTurnDurationMs: () =>
          getLastCompletedTurnDuration(updatedTabMessages),
        refusedBeforeStart: isRefusedBeforeStartErrorData(data),
      });

    if (shouldDetectStaleSession && updatedTab) {
      if (staleSessionInfo) {
        set((state) => {
          const currentWc = state.worktreeChats[key];
          if (!currentWc) {
            return state;
          }

          const tabs = currentWc.tabs.map((tab) =>
            tab.id === chatId
              ? { ...tab, ...staleSessionTabPatch(tab, staleSessionInfo) }
              : tab,
          );
          const updated = { ...currentWc, tabs };
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: updated,
            },
          };
        });

        updatedWc = get().worktreeChats[key];
        updatedTab = updatedWc?.tabs.find((t) => t.id === chatId);
        if (updatedTab?.role === 'primary') {
          const scope = {
            projectId: event.projectId,
            worktreeId: event.worktreeId,
          };
          if (isScopeRevisionedLive(get(), scope.projectId, scope.worktreeId))
            void get().dispatchChatCommand(
              scope,
              {
                type: 'chat.patch_tab_settings',
                tabId: chatId,
                patch: { sdkSessionId: null },
              },
              { quietIfUnavailable: true },
            );
          if (typeof data.canopy_turn_user_message_id === 'string')
            composerRecoveryStore.recordAbort(
              composerRecoveryKey({ ...scope, chatId }),
              {
                lastUserMessageId: data.canopy_turn_user_message_id,
                userMessageCount: 0,
              },
            );
        }
      }
    } else if (
      isTerminal &&
      (updatedTab?.lastTurnWasResumeAttempt !== undefined ||
        updatedTab?.cancelRequestedByUser === true)
    ) {
      set((state) => {
        const currentWc = state.worktreeChats[key];
        if (!currentWc) {
          return state;
        }

        const tabs = currentWc.tabs.map((tab) =>
          tab.id === chatId
            ? {
                ...tab,
                lastTurnWasResumeAttempt: undefined,
                cancelRequestedByUser: undefined,
              }
            : tab,
        );
        const updated = { ...currentWc, tabs };
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: updated,
          },
        };
      });

      updatedWc = get().worktreeChats[key];
      updatedTab = updatedWc?.tabs.find((t) => t.id === chatId);
    }

    if (updatedTab?.staleSessionDetected) {
      return;
    }

    if (
      (updatedTab?.status === 'idle' || updatedTab?.status === 'error') &&
      updatedTab.queuedMessages[0]?.hostQueueEntryId !== undefined
    ) {
      const keepStreaming =
        !revisionedScopeKnown &&
        updatedTab.status === 'idle' &&
        updatedTab.queuedMessages[0]?.editLocked !== true;
      const retirePlanRequest =
        keepStreaming && retiresSupersededPlanExit(updatedTab);
      const clearPlanCard = retirePlanRequest;
      if (keepStreaming) tagStatusWrite(chatId, 'keep-streaming');
      if (keepStreaming || clearPlanCard) {
        set((state) => {
          const currentWc = state.worktreeChats[key];
          if (!currentWc) return state;
          const tabs = currentWc.tabs.map((t) =>
            t.id === chatId
              ? {
                  ...t,
                  ...(clearPlanCard ? { pendingPlanExit: undefined } : {}),
                  ...(retirePlanRequest
                    ? { pendingPlanExitRequestId: undefined }
                    : {}),
                  ...(keepStreaming ? { status: 'streaming' as const } : {}),
                }
              : t,
          );
          return {
            ...(clearPlanCard
              ? {
                  pendingPlanExits: clearPendingPlanExitForChat(
                    state.pendingPlanExits,
                    event.projectId,
                    event.worktreeId,
                    chatId,
                  ),
                }
              : {}),
            worktreeChats: {
              ...state.worktreeChats,
              [key]: { ...currentWc, tabs },
            },
          };
        });
      }
    }

    if (
      (updatedTab?.status === 'idle' || updatedTab?.status === 'error') &&
      updatedTab.queuedMessages.length > 0 &&
      updatedTab.queuedMessages[0]?.hostQueueEntryId === undefined &&
      updatedTab.editingQueuedMessageIndex !== 0
    ) {
      const flushDelay = updatedTab.status === 'error' ? 500 : 0;
      const doFlush = (): void => {
        const currentWc = get().worktreeChats[key];
        const currentTab = currentWc?.tabs.find((t) => t.id === chatId);
        if (!currentTab || currentTab.queuedMessages.length === 0) return;
        if (
          currentTab.queuedMessages[0]?.hostQueueEntryId !== undefined ||
          currentTab.queuedMessages[0]?.queuedHookQueueId !== undefined
        ) {
          return;
        }
        if (currentTab.editingQueuedMessageIndex === 0) return;

        const [nextMessage, ...remaining] = currentTab.queuedMessages;
        if (!ownsLocalSend(nextMessage.dispatchOptions?.localAccountEpoch))
          return;
        const isForceQueuedMessageFlush =
          currentTab.forceQueuedMessageCancelPending === true;
        const { pendingAttachments, options: attachmentOptions } =
          queuedSendAttachments(currentTab.pendingAttachments, nextMessage);
        set((state) => {
          const wc2 = state.worktreeChats[key];
          if (!wc2) return state;
          const tabs = wc2.tabs.map((t) => {
            if (t.id !== chatId) return t;
            const nextEditingIndex =
              t.editingQueuedMessageIndex !== undefined &&
              t.editingQueuedMessageIndex > 0
                ? t.editingQueuedMessageIndex - 1
                : t.editingQueuedMessageIndex;
            return {
              ...t,
              queuedMessages: remaining,
              pendingAttachments,
              forceQueuedMessageCancelPending: isForceQueuedMessageFlush
                ? undefined
                : t.forceQueuedMessageCancelPending,
              ignoreNextCancellationTerminal: isForceQueuedMessageFlush
                ? isCancellationTerminal
                  ? true
                  : undefined
                : t.ignoreNextCancellationTerminal,
              ...(nextEditingIndex !== undefined
                ? { editingQueuedMessageIndex: nextEditingIndex }
                : {}),
            };
          });
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: { ...wc2, tabs },
            },
          };
        });
        void get().sendMessage(
          nextMessage.text,
          nextMessage.fileReferences,
          {
            projectId: event.projectId,
            worktreeId: event.worktreeId,
            chatId,
          },
          nextMessage.inputMode,
          keepDequeuedTerminalPrompt(
            {
              projectId: event.projectId,
              worktreeId: event.worktreeId,
              chatId,
            },
            nextMessage,
            attachmentOptions
              ? {
                  ...queuedDraftOptions(nextMessage.dispatchOptions),
                  ...attachmentOptions,
                }
              : queuedDraftOptions(nextMessage.dispatchOptions),
          ),
        );
      };

      if (flushDelay > 0) {
        setTimeout(doFlush, flushDelay);
      } else {
        doFlush();
      }
    }
  },

  handleHookTabStarted: (event): void => {
    const wtKey = `${event.projectId}/${event.worktreeId}`;
    if (!canReceiveWorktreeChatActivity(event.projectId, event.worktreeId)) {
      return;
    }

    recordWorktreeChatTouch(wtKey);
    installRuntimeDivergenceDetectorSafely();
    const queuedMessage = event.queuedMessage;
    const hookRow: QueuedChatMessage | undefined = queuedMessage && {
      text: queuedMessage.text,
      reason: queuedMessage.reason,
      queuedHookQueueId: queuedMessage.queueId,
      ...(queuedMessage.forceLocked && { forceLocked: true }),
    };
    const isQueuedPlaceholder = queuedMessage !== undefined;
    let insertedIntoLoadedWorktree = false;
    const canonicalOwnsStatus = isScopeRevisionedLive(
      get(),
      event.projectId,
      event.worktreeId,
    );
    const hookRuntime = get().runtimeByChatId[event.chatId];
    const startedStatus: ChatTab['status'] = !canonicalOwnsStatus
      ? 'streaming'
      : hookRuntime
        ? chatRuntimeStatusToTabStatus(hookRuntime)
        : 'idle';
    const startedError =
      startedStatus === 'error' ? (hookRuntime?.error?.message ?? null) : null;
    const hookLease =
      !isQueuedPlaceholder &&
      canonicalOwnsStatus &&
      startedStatus !== 'streaming'
        ? createSendingLease(`hook:${event.chatId}`, 'hook', Date.now())
        : undefined;
    let hookLeaseIssued = false;
    if (!isQueuedPlaceholder) tagStatusWrite(event.chatId, 'hook-start');

    let selectedPlaceholderStarted = false;
    set((state) => {
      const wc = state.worktreeChats[wtKey];
      if (!wc) {
        return state;
      }
      insertedIntoLoadedWorktree = true;

      const existingIndex = wc.tabs.findIndex((tab) => tab.id === event.chatId);
      const existingTab =
        existingIndex >= 0 ? wc.tabs[existingIndex] : undefined;
      selectedPlaceholderStarted =
        !isQueuedPlaceholder &&
        existingTab?.queuedHookPlaceholder === true &&
        wc.activeTabId === event.chatId;
      if (
        existingTab &&
        (existingTab.queuedHookPlaceholder
          ? existingTab.queuedHookChatCreated && hookRow?.forceLocked
          : hookRow?.forceLocked ||
            existingTab.queuedMessages.some(
              (row) => row.queuedHookQueueId !== undefined,
            ))
      ) {
        const otherRows = existingTab.queuedMessages.filter(
          (row) => row.queuedHookQueueId === undefined,
        );
        const queuedMessages = hookRow ? [...otherRows, hookRow] : otherRows;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [wtKey]: {
              ...wc,
              tabs: wc.tabs.map((tab) =>
                tab === existingTab
                  ? keepOpenEdit(tab, { ...tab, queuedMessages })
                  : tab,
              ),
            },
          },
        };
      }
      if (existingTab && queuedMessage) {
        const mutationKey = `${wtKey}/${event.chatId}`;
        const refreshed = refreshQueuedHookStatus(
          existingTab,
          event,
          event.queuedHookStatusOnly
            ? undefined
            : {
                snapshot: fromPersistedTab(event.tab),
                get,
                pendingPlan: hasPendingPlanMutation(get, mutationKey),
                pendingModel:
                  state.pendingModelChanges[mutationKey] !== undefined,
              },
        );
        if (refreshed === existingTab) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [wtKey]: {
              ...wc,
              tabs: wc.tabs.map((tab) =>
                tab === existingTab ? refreshed : tab,
              ),
            },
          },
        };
      }
      if (
        existingTab &&
        state.chatStateSync[wtKey]?.phase === 'live' &&
        existingTab.queuedHookPlaceholder !== true
      ) {
        if (!event.activateTab || wc.activeTabId === event.chatId) {
          return state;
        }
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [wtKey]: { ...wc, activeTabId: event.chatId },
          },
        };
      }
      const preservedLocalQueuedMessages =
        existingTab?.queuedHookPlaceholder === true
          ? existingTab.queuedMessages.filter(
              (message) =>
                message.queuedHookQueueId === undefined &&
                message.hostQueueEntryId === undefined,
            )
          : [];
      const nextLocalQueuedMessages = hookRow
        ? [hookRow, ...preservedLocalQueuedMessages]
        : preservedLocalQueuedMessages;
      const preservedQueuedMessages = preserveHostQueueMirror(
        existingTab?.queuedMessages,
        nextLocalQueuedMessages,
      );
      const snapshot = fromPersistedTab(event.tab);
      const baseNextTab: ChatTab = queuedMessage
        ? {
            ...snapshot,
            status: 'idle',
            error: null,
            queuedMessages: preservedQueuedMessages,
            queuedHookPlaceholder: true,
            queuedHookStatusOrder: queuedMessage.statusOrder,
            ...(queuedMessage.hookInfo
              ? { queuedHookInfo: queuedMessage.hookInfo }
              : {}),
            lastEventAt: Date.now(),
          }
        : {
            ...snapshot,
            ...(existingTab?.queuedHookChatCreated
              ? { approvalMode: existingTab.approvalMode }
              : {}),
            status: startedStatus,
            error: startedError,
            ...(hookLease ? { sendingLease: hookLease } : {}),
            queuedMessages: preservedQueuedMessages,
            lastEventAt: Date.now(),
          };
      hookLeaseIssued = hookLease !== undefined;
      const nextTabWithSettings = applyQueuedHookPlaceholderTabSettings(
        baseNextTab,
        !isQueuedPlaceholder &&
          !existingTab?.queuedMessages.some(
            (row) => row.queuedHookQueueId && row.forceLocked,
          )
          ? existingTab
          : undefined,
      );
      const nextTabWithInputs = keepUnsentAttachments(
        nextTabWithSettings,
        existingTab,
      );
      const nextTab = preserveHostQueueSummaryForTab(
        existingTab,
        existingTab
          ? keepOpenEdit(existingTab, nextTabWithInputs)
          : nextTabWithInputs,
      );
      const updatedTabs =
        existingIndex >= 0
          ? wc.tabs.map((tab) => (tab.id === event.chatId ? nextTab : tab))
          : [...wc.tabs, nextTab];

      return {
        worktreeChats: {
          ...state.worktreeChats,
          [wtKey]: {
            ...wc,
            tabs: updatedTabs,
            activeTabId: event.activateTab ? event.chatId : wc.activeTabId,
          },
        },
      };
    });

    if (hookLease && hookLeaseIssued) {
      scheduleSendingLeaseExpiry(wtKey, event.chatId, hookLease);
    }

    if (insertedIntoLoadedWorktree) {
      if (!isQueuedPlaceholder) {
        const updated = get().worktreeChats[wtKey];
        if (
          selectedPlaceholderStarted &&
          !event.activateTab &&
          updated?.activeTabId === event.chatId &&
          isScopeRevisionedLive(get(), event.projectId, event.worktreeId)
        ) {
          void get().dispatchChatCommand(
            { projectId: event.projectId, worktreeId: event.worktreeId },
            { type: 'chat.activate_tab', tabId: event.chatId },
          );
        }
        const insertedTab = updated?.tabs.find((t) => t.id === event.chatId);
        if (insertedTab && insertedTab.kind !== 'file') {
          requestTabDiscovery({
            projectId: event.projectId,
            worktreeId: event.worktreeId,
            chatId: event.chatId,
            pluginSelections: insertedTab.pluginSelections,
            providerType: resolveDiscoveryProviderType(insertedTab),
          });
        }
      }
    } else {
      queuePendingHydrationEvent(wtKey, { kind: 'hook-started', event });
      ensureHydratedAndReplayPendingEvents(event.projectId, event.worktreeId);
    }
  },

  handleHookQueueRemoved: (event): void => {
    const key = `${event.projectId}/${event.worktreeId}`;
    discardPendingHookPlaceholder(key, event.queueId);
    const draft = get().getTabDraft(event.chatId);
    let kept = false;
    set((state) => {
      const wc = state.worktreeChats[key];
      const tab = wc?.tabs.find((candidate) => candidate.id === event.chatId);
      if (
        !wc ||
        !tab ||
        !tab.queuedMessages.some(
          (message) => message.queuedHookQueueId === event.queueId,
        )
      )
        return state;
      const queuedMessages = tab.queuedMessages.filter(
        (row) => row.queuedHookQueueId !== event.queueId,
      );
      if (!tab.queuedHookPlaceholder) {
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...wc,
              tabs: wc.tabs.map((candidate) =>
                candidate === tab
                  ? keepOpenEdit(tab, { ...tab, queuedMessages })
                  : candidate,
              ),
            },
          },
        };
      }
      const rest = withoutQueuedHook(tab, queuedMessages);
      kept =
        !state.closingChatTabs[key]?.has(event.chatId) &&
        !isPristineChatTab(rest, {
          ...state,
          tabDrafts: draft ? { [event.chatId]: draft } : {},
        });
      if (kept) {
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...wc,
              tabs: wc.tabs.map((candidate) =>
                candidate === tab ? rest : candidate,
              ),
            },
          },
        };
      }
      const tabs = wc.tabs.filter((candidate) => candidate.id !== event.chatId);
      return {
        worktreeChats: {
          ...state.worktreeChats,
          [key]: {
            ...wc,
            tabs,
            activeTabId:
              wc.activeTabId === event.chatId
                ? (tabs[tabs.length - 1]?.id ?? '')
                : wc.activeTabId,
          },
        },
      };
    });
    if (kept) saveKeptHookTab(event, event.chatId, get);
  },

  handleSessionImported: (event): void => {
    const wtKey = `${event.projectId}/${event.worktreeId}`;

    set((state) => {
      const wc = state.worktreeChats[wtKey];
      if (!wc || !hydratedKeys.has(wtKey)) {
        return state;
      }

      const alreadyInserted = wc.tabs.some((tab) => tab.id === event.chatId);
      const tabs = alreadyInserted
        ? wc.tabs
        : relabelFileTabs([...wc.tabs, fromPersistedTab(event.tab)]);
      return {
        worktreeChats: {
          ...state.worktreeChats,
          [wtKey]: {
            ...wc,
            tabs,
            activeTabId: event.activateTab ? event.chatId : wc.activeTabId,
          },
        },
      };
    });

    void (async (): Promise<void> => {
      const projectsStore = useProjectsStore.getState();
      const destinationExists = projectsStore.projects.some(
        (project) =>
          project.id === event.projectId &&
          project.type !== 'cowork' &&
          project.worktrees.some(
            (worktree) => worktree.uuid === event.worktreeId,
          ),
      );
      if (!destinationExists) {
        await projectsStore.loadProjects({ silent: true });
      }

      if (!event.activateTab) {
        return;
      }
      if (isCoworkChatTarget(event.projectId)) {
        const { useStandaloneChatStore } =
          await import('../../standaloneChatStore');
        const standaloneStore = useStandaloneChatStore.getState();
        useNavigationStore.getState().navigate('chat');
        await standaloneStore.refreshWorkEntries(event.projectId);
        await standaloneStore.openWorkEntryFromSidebar(
          event.projectId,
          event.worktreeId,
        );
        get().switchTab(event.chatId, {
          projectId: event.projectId,
          worktreeId: event.worktreeId,
        });
        return;
      }
      useNavigationStore.getState().navigate('main');
      get().selectWorktree(event.projectId, event.worktreeId);
      if (!hydratedKeys.has(wtKey)) {
        await get().loadTabsForTarget(event.projectId, event.worktreeId);
      }
      get().switchTab(event.chatId, {
        projectId: event.projectId,
        worktreeId: event.worktreeId,
      });
    })();
  },

  handleTabDescriptionUpdated: (
    projectId,
    worktreeId,
    chatId,
    description,
  ): void => {
    const key = `${projectId}/${worktreeId}`;
    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;

      const updatedTabs = wc.tabs.map((tab) =>
        tab.id === chatId ? { ...tab, description } : tab,
      );
      const updated = { ...wc, tabs: updatedTabs };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
  },

  verifyStreamingTabs: async (): Promise<void> => {
    installRuntimeDivergenceDetectorSafely();
    const initial = get();
    const allChats = initial.worktreeChats;

    const canonicalTargets: {
      key: string;
      projectId: string;
      worktreeId: string;
      chatId: string;
      runtime: ChatRuntimeState;
    }[] = [];
    const toVerify: { projectId: string; worktreeId: string; key: string }[] =
      [];
    for (const [key, wc] of Object.entries(allChats)) {
      const slashIdx = key.indexOf('/');
      const projectId = key.slice(0, slashIdx);
      const worktreeId = key.slice(slashIdx + 1);
      const canonicalScope = isScopeRevisionedLive(
        initial,
        projectId,
        worktreeId,
      );
      let legacyStreaming = false;
      for (const tab of wc.tabs) {
        const runtime = initial.runtimeByChatId[tab.id];
        if (canonicalScope && runtime && !isClaudeTerminalModeTab(tab)) {
          if (
            tab.status === 'streaming' ||
            canonicalTurnStateFor(runtime) === 'active'
          ) {
            canonicalTargets.push({
              key,
              projectId,
              worktreeId,
              chatId: tab.id,
              runtime,
            });
          }
        } else if (tab.status === 'streaming') {
          legacyStreaming = true;
        }
      }
      if (legacyStreaming) toVerify.push({ projectId, worktreeId, key });
    }

    if (toVerify.length === 0 && canonicalTargets.length === 0) return;
    const canonicalChatKeys = new Set(
      canonicalTargets.map(({ key, chatId }) => `${key}/${chatId}`),
    );

    const [results, canonicalResults] = await Promise.all([
      Promise.all(
        toVerify.map(
          async ({
            projectId,
            worktreeId,
            key,
          }): Promise<StreamingTabVerificationResult | null> => {
            try {
              const active = await chatBackendFor({
                projectId,
              }).chat.activeSessions({
                projectId,
                worktreeId,
              });
              return {
                key,
                projectId,
                worktreeId,
                activeSet: new Set(active.activeChatIds),
                sessionByChatId: new Map(
                  (active.sessions ?? []).map((s) => [s.chatId, s]),
                ),
              };
            } catch {
              return null;
            }
          },
        ),
      ),
      Promise.all(
        canonicalTargets.map(
          async ({
            key,
            projectId,
            worktreeId,
            chatId,
            runtime,
          }): Promise<CanonicalVerification> => {
            let state: CanonicalTurnState = 'unknown';
            try {
              state = (
                await confirmCanonicalTurn({ projectId, worktreeId, chatId })
              ).state;
            } catch {}
            return { key, projectId, worktreeId, chatId, runtime, state };
          },
        ),
      ),
    ]);

    let anyStillPreserved = false;
    const liveTasks = useLiveBackgroundTaskStore.getState();
    set((state) => {
      let changed = false;
      const nextChats = { ...state.worktreeChats };
      const now = Date.now();

      for (const result of canonicalResults) {
        if (result.state === 'unknown') {
          anyStillPreserved = true;
          continue;
        }
        if (state.runtimeByChatId[result.chatId] !== result.runtime) continue;
        const wc = nextChats[result.key];
        if (!wc) continue;
        let tabsChanged = false;
        const updatedTabs = wc.tabs.map((tab) => {
          if (tab.id !== result.chatId) return tab;
          if (result.state === 'active') {
            if (tab.status === 'streaming') return tab;
            tagStatusWrite(tab.id, 'verify-streaming-tabs');
            tabsChanged = true;
            return { ...tab, status: 'streaming' as const, error: null };
          }
          if (tab.status !== 'streaming') return tab;
          tagStatusWrite(tab.id, 'verify-streaming-tabs');
          tabsChanged = true;
          const failed = result.runtime?.status === 'failed';
          return {
            ...tab,
            status: failed ? ('error' as const) : ('idle' as const),
            ...(failed
              ? { error: result.runtime?.error?.message ?? tab.error }
              : {}),
            messages: closeOpenToolUseBlocks(
              closeOpenTurnTimers(tab.messages),
              {
                liveness: selectChildToolLiveness(
                  liveTasks,
                  result.projectId,
                  result.worktreeId,
                  tab.id,
                ),
                codexRootThreadId: tab.sdkSessionId,
              },
            ),
            currentTodos: undefined,
            currentTaskTodos: undefined,
          };
        });
        if (tabsChanged) {
          changed = true;
          nextChats[result.key] = { ...wc, tabs: updatedTabs };
        }
      }

      for (const result of results) {
        if (!result) continue;
        const { key, projectId, worktreeId, activeSet, sessionByChatId } =
          result;
        const wc = nextChats[key];
        if (!wc) continue;

        let tabsChanged = false;
        const updatedTabs = wc.tabs.map((tab) => {
          if (tab.status !== 'streaming') return tab;
          if (canonicalChatKeys.has(`${key}/${tab.id}`)) return tab;
          if (activeSet.has(tab.id)) return tab;
          const runtime = state.runtimeByChatId[tab.id];
          if (
            runtime?.activeTurn &&
            ['starting', 'streaming', 'completing', 'awaiting_input'].includes(
              runtime.status,
            )
          ) {
            return tab;
          }
          if (tab.deferredToolsReload) {
            anyStillPreserved = true;
            return tab;
          }
          if (shouldPreserveRecentStreamingActivity(tab, now)) {
            anyStillPreserved = true;
            return tab;
          }
          if (
            shouldPreserveStreamingOnRestore(
              tab,
              sessionByChatId.get(tab.id),
              now,
            )
          ) {
            anyStillPreserved = true;
            return tab;
          }
          if (
            hasPendingPromptForLiveTab(tab, {
              projectId,
              worktreeId,
              pendingQuestions: state.pendingQuestions,
              pendingApprovals: state.pendingApprovals,
            })
          ) {
            anyStillPreserved = true;
            return tab;
          }
          tabsChanged = true;
          return {
            ...tab,
            status: 'idle' as const,
            messages: closeOpenToolUseBlocks(
              closeOpenTurnTimers(tab.messages),
              {
                liveness: selectChildToolLiveness(
                  liveTasks,
                  projectId,
                  worktreeId,
                  tab.id,
                ),
                codexRootThreadId: tab.sdkSessionId,
              },
            ),
            currentTodos: undefined,
            currentTaskTodos: undefined,
          };
        });

        if (tabsChanged) {
          changed = true;
          const updated = { ...wc, tabs: updatedTabs };
          nextChats[key] = updated;
        }
      }

      return changed ? { worktreeChats: nextChats } : state;
    });

    if (anyStillPreserved) {
      scheduleStreamingVerification();
    }
    scheduleIdleChatUnload();
  },
});
