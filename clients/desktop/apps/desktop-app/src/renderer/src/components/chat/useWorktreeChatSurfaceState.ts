import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { ownsLocalSend } from '@/stores/chat/local-send-owner';
import {
  dispatchEditedSchedule,
  scheduleWarningKey,
  sendEditedSchedule,
  setScheduleWarning,
  useScheduleWarnings,
} from '@/lib/sendEditedSchedule';
import { attachmentMetasFromPaths } from '@/stores/chat/attachments';
import { newComposerMessageId } from '@/stores/chat/ids';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import {
  type AppAdvisorJson,
  type ChatAttachmentPromptContext,
  type ChatInterfaceMode,
  type FileReference,
  type ScheduledActivity,
  type WorktreeSelection,
} from '@canopy/desktop-shared/types';
import {
  useChatStore,
  useChatTabRenderState,
  useWorktreeChatRenderState,
  type ChatRenderTarget,
  type QueuedChatMessage,
} from '@/stores/chatStore';
import {
  resolveChatInterfaceSurface,
  useClaudeTerminalStore,
  type ClaudeTerminalClientState,
} from '@/stores/claudeTerminalStore';
import {
  getEffectiveClaudeChatInterfaceMode,
  useClaudeTuiChatsEnabled,
} from '@/lib/claude-tui-chats';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useAutomationsStore } from '@/stores/automationsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useTransientRetryState } from '@/stores/transientRetryBannerStore';
import {
  attemptsInChat,
  getScheduledMessagesForChat,
  withoutAttempts,
  type ScheduledQueuedMessage,
} from '@/lib/worktreeSessionPromptAutomations';
import { isClaudeTerminalEligibleChatTab } from '@/lib/chat-provider';
import { isCoworkChatTarget } from '@/lib/cowork';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { hasPendingUsageLimitResume } from '@/lib/scheduledUsageLimitResume';
import {
  liveReplyKey,
  presentLiveReplies,
  selectLiveChat,
  useWebCoreLiveReplyStore,
  type LiveChatState,
} from '@/stores/chat/web-core/live-replies';
import type { ActiveComposerView, ActiveTranscriptView } from './types';
import { toActiveComposerView, toActiveTranscriptView } from './types';

const SCHEDULE_WARNING =
  "Couldn't confirm the scheduled message. Check its schedule in Workflows before sending again.";

export function getWorktreeChatSelection(
  selection: WorktreeSelection | null,
): WorktreeSelection | null {
  if (!selection || isCoworkChatTarget(selection.projectId)) {
    return null;
  }
  return selection;
}

export function useWorktreeChatSelection(): WorktreeSelection | null {
  return useChatStore(
    useShallow((s): WorktreeSelection | null =>
      getWorktreeChatSelection(s.selectedWorktree),
    ),
  );
}

export function composerInterfaceMode(
  projectId: string,
  mode: ChatInterfaceMode | undefined,
  claudeTuiChatsEnabled: boolean,
): ChatInterfaceMode {
  return isPairedComputerId(projectId)
    ? (mode ?? 'canopy')
    : getEffectiveClaudeChatInterfaceMode(mode, claudeTuiChatsEnabled);
}

export interface WorktreeChatInterfaceContext {
  chatId: string;
  interfaceMode: ChatInterfaceMode;
  providerIsClaude: boolean;
}

export interface WorktreeChatTabSurfaceState {
  selectedWorktree: WorktreeSelection | null;
  tabExists: boolean;
  isActiveTab: boolean;
  transcript: ActiveTranscriptView | null;
  composerTab: ActiveComposerView | null;
  interfaceContext: WorktreeChatInterfaceContext | null;
  claudeTerminalRuntime: ClaudeTerminalClientState | undefined;
  claudeTerminalTurnState: ClaudeTerminalClientState['turnState'] | undefined;
  claudeTerminalActiveTurn: boolean;
  terminalBusy: boolean;
  isClaudeCodeChatMode: boolean;
  chatActiveTabReport: AppAdvisorJson | null;
  scheduledMessages: ScheduledQueuedMessage[];
  editingScheduledId: string | null;
  setEditingScheduledId: (automationId: string | null) => void;
  runningScheduledIds: ReadonlySet<string>;
  scheduledMessageError: string | null;
  handleResetToPoint: ((userMessageId: string) => Promise<void>) | undefined;
  handleClearQueuedMessage: (index: number) => void;
  handleForceQueuedMessage: (index: number) => void;
  handleEditQueuedMessage: (index: number | null) => void;
  handleSaveQueuedMessage: (
    index: number,
    text: string,
    fileReferences: FileReference[],
    attachmentPaths: string[],
    attachmentPromptContexts: ChatAttachmentPromptContext[] | undefined,
    inputMode: 'typed' | 'voice',
    scheduledSendDraft: { runAt: string } | undefined,
    expected?: QueuedChatMessage,
    localAccountEpoch?: number,
  ) => void;
  handleSaveScheduledMessage: (
    automationId: string,
    text: string,
    fileReferences: FileReference[],
    attachmentPaths: string[],
    attachmentPromptContexts: ChatAttachmentPromptContext[] | undefined,
    inputMode: 'typed' | 'voice',
    scheduledSendDraft: { runAt: string } | undefined,
    expected?: QueuedChatMessage,
    localAccountEpoch?: number,
  ) => void;
  handleClearScheduledMessage: (automationId: string) => void;
  handleSendScheduledMessageNow: (automationId: string) => void;
}

function liveChatKey(
  target: { projectId: string; worktreeId: string; chatId: string } | null,
): string | null {
  return target === null ? null : liveReplyKey(target);
}

function withLiveReplies(
  transcript: ActiveTranscriptView | null,
  live: LiveChatState,
): ActiveTranscriptView | null {
  if (transcript === null || live.replies.length === 0) return transcript;
  const provisional = presentLiveReplies(
    live.replies,
    transcript.messages,
    live.turnRuns,
  );
  return provisional.length === 0
    ? transcript
    : { ...transcript, messages: [...transcript.messages, ...provisional] };
}

export function useWorktreeChatTabSurfaceState(
  chatTabId: string | null | undefined,
  worktreeSelection?: WorktreeSelection | null,
): WorktreeChatTabSurfaceState {
  const claudeTuiChatsEnabled = useClaudeTuiChatsEnabled();
  const resolvedChatTabId = chatTabId ?? '';
  const hasWorktreeOverride = worktreeSelection !== undefined;
  const selectedWorktree = useChatStore(
    useShallow((s) => getWorktreeChatSelection(s.selectedWorktree)),
  );
  const resolvedWorktree = hasWorktreeOverride
    ? worktreeSelection
    : selectedWorktree;
  const chatTarget = useMemo(
    (): ChatRenderTarget | null =>
      resolvedWorktree
        ? {
            projectId: resolvedWorktree.projectId,
            worktreeId: resolvedWorktree.worktreeId,
            chatId: resolvedChatTabId,
          }
        : null,
    [resolvedWorktree, resolvedChatTabId],
  );
  const tabExists = useChatTabRenderState(
    chatTarget,
    (entry) => entry.tab !== undefined,
  );
  const isActiveTab = useWorktreeChatRenderState(
    resolvedWorktree
      ? `${resolvedWorktree.projectId}/${resolvedWorktree.worktreeId}`
      : null,
    (chatState) => chatState?.activeTabId === resolvedChatTabId,
  );
  const stagedSelectionCount = useChatStore(
    (s) => s.pendingEditorSelections[resolvedChatTabId]?.length ?? 0,
  );
  const committedTranscript = useChatTabRenderState(
    chatTarget,
    useShallow(({ tab, runtime }): ActiveTranscriptView | null => {
      if (!tab || tab.kind === 'file') return null;
      return toActiveTranscriptView(tab, runtime);
    }),
  );
  const liveChat = useWebCoreLiveReplyStore((state) =>
    selectLiveChat(state, liveChatKey(chatTarget)),
  );
  const transcript = useMemo(
    () => withLiveReplies(committedTranscript, liveChat),
    [committedTranscript, liveChat],
  );
  const composerTab = useChatTabRenderState(
    chatTarget,
    useShallow(({ tab }): ActiveComposerView | null => {
      if (!tab || tab.kind === 'file') return null;
      return {
        ...toActiveComposerView(tab, { includeActiveAgentStep: true }),
        interfaceMode: composerInterfaceMode(
          chatTarget?.projectId ?? '',
          tab.interfaceMode,
          claudeTuiChatsEnabled,
        ),
      };
    }),
  );
  const interfaceContext = useChatTabRenderState(
    chatTarget,
    useShallow(({ tab }): WorktreeChatInterfaceContext | null => {
      if (!tab || tab.kind === 'file') return null;
      return {
        chatId: tab.id,
        interfaceMode: claudeTuiChatsEnabled
          ? getEffectiveClaudeChatInterfaceMode(tab.interfaceMode)
          : 'canopy',
        providerIsClaude: isClaudeTerminalEligibleChatTab(tab),
      };
    }),
  );
  const claudeTerminalRuntime = useClaudeTerminalStore((s) => {
    if (!resolvedWorktree || !interfaceContext || !claudeTuiChatsEnabled) {
      return undefined;
    }
    return s.byChat[
      `${resolvedWorktree.projectId}/${resolvedWorktree.worktreeId}/${resolvedChatTabId}`
    ];
  });
  const claudeTerminalTurnState = claudeTerminalRuntime?.turnState;
  const interfaceMode = interfaceContext?.interfaceMode ?? 'canopy';
  const interfaceSurface = resolveChatInterfaceSurface(
    interfaceMode,
    claudeTerminalRuntime,
  );
  const isClaudeCodeChatMode =
    interfaceContext?.providerIsClaude === true &&
    interfaceSurface === 'terminal';
  const canopyNativeBusy = composerTab?.status === 'streaming';
  const terminalBusy =
    claudeTerminalTurnState === 'starting' ||
    claudeTerminalTurnState === 'running' ||
    claudeTerminalTurnState === 'cleaning_up' ||
    (claudeTerminalTurnState === 'error' &&
      claudeTerminalRuntime?.terminalId !== undefined);
  const claudeTerminalActiveTurn =
    claudeTerminalTurnState === 'starting' ||
    claudeTerminalTurnState === 'running' ||
    claudeTerminalTurnState === 'cleaning_up';
  const interfaceToggleDisabled =
    interfaceContext && interfaceContext.providerIsClaude
      ? terminalBusy
        ? ('terminal-running' as const)
        : canopyNativeBusy
          ? ('canopy-native-busy' as const)
          : ('none' as const)
      : ('hidden' as const);

  const tabTarget = useMemo(
    () =>
      resolvedWorktree && resolvedChatTabId
        ? {
            projectId: resolvedWorktree.projectId,
            worktreeId: resolvedWorktree.worktreeId,
            chatId: resolvedChatTabId,
          }
        : null,
    [resolvedChatTabId, resolvedWorktree],
  );
  const transientRetry = useTransientRetryState(tabTarget);

  const automationsActivities = useAutomationsStore((s) => s.activities);
  const automationsRuns = useAutomationsStore((s) => s.recentRuns);
  const deleteAutomationActivity = useAutomationsStore((s) => s.deleteActivity);
  const cancelAutomationRun = useAutomationsStore((s) => s.cancelRun);
  const createAutomationActivity = useAutomationsStore((s) => s.createActivity);
  const updateAutomationActivity = useAutomationsStore((s) => s.updateActivity);
  const runAutomationNow = useAutomationsStore((s) => s.runNow);
  const projects = useProjectsStore((s) => s.projects);
  const scheduleModalOpen = useChatStore((s) => s.scheduledSendModalOpen);
  const [editingScheduledId, setEditingScheduledId] = useState<string | null>(
    null,
  );
  useEffect(
    () =>
      useWorkspaceContextStore.subscribe((next, previous) => {
        if (next.accountEpoch !== previous.accountEpoch) {
          setEditingScheduledId(null);
          setScheduledMessageError(null);
        }
      }),
    [],
  );
  const pendingScheduledSends = useRef(new Set<string>());
  const [runningScheduledIds, setRunningScheduledIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [scheduledMessageError, setScheduledMessageError] = useState<
    string | null
  >(null);
  const messageOwner = useWorkspaceContextStore((state) => state.messageOwner);
  const warningKey =
    messageOwner && tabTarget
      ? scheduleWarningKey(messageOwner, tabTarget)
      : undefined;
  const checkSchedule = useScheduleWarnings(
    (keys) => warningKey !== undefined && keys.has(warningKey),
  );
  const isChatKindTab = composerTab !== null;

  const listedScheduledMessages = useMemo<ScheduledQueuedMessage[]>(() => {
    if (!resolvedWorktree || !isChatKindTab) return [];
    return getScheduledMessagesForChat({
      activities: automationsActivities,
      workspaceId: resolvedWorktree.projectId,
      worktreeId: resolvedWorktree.worktreeId,
      chatId: resolvedChatTabId,
      recentRuns: automationsRuns,
    });
  }, [
    resolvedChatTabId,
    isChatKindTab,
    automationsActivities,
    automationsRuns,
    resolvedWorktree,
  ]);
  const arrivedAttempts = attemptsInChat(
    listedScheduledMessages,
    transcript?.messages ?? [],
  ).join('\n');
  const scheduledMessages = useMemo(
    () =>
      withoutAttempts(
        listedScheduledMessages,
        arrivedAttempts ? arrivedAttempts.split('\n') : [],
      ),
    [arrivedAttempts, listedScheduledMessages],
  );
  const editingScheduledGone =
    editingScheduledId !== null &&
    !scheduledMessages.some(
      (scheduled) => scheduled.automationId === editingScheduledId,
    );
  useEffect(() => {
    if (editingScheduledGone) setEditingScheduledId(null);
  }, [editingScheduledGone]);

  const usageLimitBannerVisible =
    (resolvedWorktree === null ||
      !isPairedComputerId(resolvedWorktree.projectId)) &&
    composerTab?.llmProviderUsageLimitBanner !== undefined &&
    composerTab.dismissedLlmProviderUsageLimitBannerKey !==
      composerTab.llmProviderUsageLimitBanner.dismissKey;
  const usageResumeScheduled = useMemo(() => {
    if (!resolvedWorktree || !isChatKindTab) return false;
    return hasPendingUsageLimitResume(
      automationsActivities,
      {
        workspaceId: resolvedWorktree.projectId,
        worktreeId: resolvedWorktree.worktreeId,
        chatId: resolvedChatTabId,
      },
      Date.now(),
    );
  }, [
    automationsActivities,
    resolvedChatTabId,
    isChatKindTab,
    resolvedWorktree,
  ]);

  const chatActiveTabReport = useMemo<AppAdvisorJson | null>(
    () =>
      composerTab
        ? {
            chatId: composerTab.id,
            title: composerTab.title,
            status: composerTab.status,
            stagedSelectionCount,
            ...(composerTab.providerType
              ? { providerType: composerTab.providerType }
              : {}),
            ...(composerTab.executionHarness
              ? { executionHarness: composerTab.executionHarness }
              : {}),
            ...(composerTab.model ? { model: composerTab.model } : {}),
            interfaceMode,
            interfaceSurface,
            ...(claudeTerminalTurnState ? { claudeTerminalTurnState } : {}),
            interfaceToggleDisabled,
            ...(usageLimitBannerVisible
              ? { usageLimitBannerVisible: true }
              : {}),
            ...(usageResumeScheduled ? { usageResumeScheduled: true } : {}),
            ...(transientRetry
              ? {
                  transientRetry: {
                    provider: transientRetry.provider,
                    attempt: transientRetry.attempt,
                    maxAttempts: transientRetry.maxAttempts,
                    nextRetryAt: transientRetry.nextRetryAt,
                    exhausted: transientRetry.exhausted,
                  },
                }
              : {}),
            ...(scheduledMessages.length > 0
              ? { scheduledMessageCount: scheduledMessages.length }
              : {}),
            ...(scheduleModalOpen ? { scheduleModalOpen: true } : {}),
            ...(editingScheduledId
              ? {
                  scheduledMessageInlineEditOpen: true,
                  scheduledMessageEditId: editingScheduledId,
                }
              : {}),
          }
        : null,
    [
      claudeTerminalTurnState,
      composerTab,
      editingScheduledId,
      interfaceMode,
      interfaceSurface,
      interfaceToggleDisabled,
      scheduleModalOpen,
      scheduledMessages.length,
      stagedSelectionCount,
      transientRetry,
      usageLimitBannerVisible,
      usageResumeScheduled,
    ],
  );

  const clearQueuedMessage = useChatStore((s) => s.clearQueuedMessage);
  const forceQueuedMessage = useChatStore((s) => s.forceQueuedMessage);
  const setEditingQueuedMessage = useChatStore(
    (s) => s.setEditingQueuedMessage,
  );
  const sendMessage = useChatStore((s) => s.sendMessage);
  const saveEditedQueuedMessage = useChatStore(
    (s) => s.saveEditedQueuedMessage,
  );
  const resetToPoint = useChatStore((s) => s.resetToPoint);
  const composerStatus = composerTab?.status ?? null;

  const worktreeSessionDisplayFields = useMemo(() => {
    if (!resolvedWorktree) return {};
    const project = projects.find(
      (entry) => entry.id === resolvedWorktree.projectId,
    );
    const worktree =
      project && project.type !== 'cowork'
        ? project.worktrees.find(
            (entry) => entry.uuid === resolvedWorktree.worktreeId,
          )
        : undefined;
    return {
      ...(project ? { workspaceName: getWorkspaceDisplayName(project) } : {}),
      ...(worktree?.branchName ? { worktreeName: worktree.branchName } : {}),
      ...(composerTab?.title ? { chatTitle: composerTab.title } : {}),
    };
  }, [composerTab?.title, projects, resolvedWorktree]);

  const buildSessionPromptAction = useCallback(
    (
      activity: ScheduledActivity | null,
      text: string,
      fileReferences: FileReference[],
      attachmentPaths: string[],
      attachmentPromptContexts: ChatAttachmentPromptContext[] | undefined,
      inputMode: 'typed' | 'voice',
    ) => {
      const existingAction = activity?.action;
      if (existingAction && existingAction.type !== 'worktree_session_prompt') {
        return null;
      }
      if (!tabTarget) return null;
      const target = existingAction ?? {
        type: 'worktree_session_prompt' as const,
        workspaceId: tabTarget.projectId,
        worktreeId: tabTarget.worktreeId,
        chatId: tabTarget.chatId,
        prompt: text,
        purpose: 'scheduled_send' as const,
        ...worktreeSessionDisplayFields,
      };
      return {
        type: 'worktree_session_prompt' as const,
        workspaceId: target.workspaceId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        prompt: text,
        ...(fileReferences.length > 0 ? { fileReferences } : {}),
        ...(attachmentPaths.length > 0 ? { attachmentPaths } : {}),
        ...(attachmentPromptContexts && attachmentPromptContexts.length > 0
          ? { attachmentPromptContexts }
          : {}),
        inputMode,
        ...(target.purpose ? { purpose: target.purpose } : {}),
        ...(target.workspaceName
          ? { workspaceName: target.workspaceName }
          : {}),
        ...(target.worktreeName ? { worktreeName: target.worktreeName } : {}),
        ...(target.chatTitle ? { chatTitle: target.chatTitle } : {}),
      };
    },
    [tabTarget, worktreeSessionDisplayFields],
  );

  const handleResetToPoint = useMemo<
    ((userMessageId: string) => Promise<void>) | undefined
  >(() => {
    if (!tabTarget || !isChatKindTab) return undefined;
    if (composerStatus === 'streaming') return undefined;
    return (userMessageId: string): Promise<void> =>
      resetToPoint(userMessageId, tabTarget);
  }, [composerStatus, isChatKindTab, resetToPoint, tabTarget]);

  const handleClearQueuedMessage = useCallback(
    (index: number): void => {
      clearQueuedMessage(index, tabTarget ?? undefined);
    },
    [clearQueuedMessage, tabTarget],
  );

  const handleForceQueuedMessage = useCallback(
    (index: number): void => {
      forceQueuedMessage(index, tabTarget ?? undefined, { releaseHold: true });
    },
    [forceQueuedMessage, tabTarget],
  );

  const handleEditQueuedMessage = useCallback(
    (index: number | null, message?: QueuedChatMessage): void => {
      void setEditingQueuedMessage(index, tabTarget ?? undefined, message);
    },
    [setEditingQueuedMessage, tabTarget],
  );

  const handleClearScheduledMessage = useCallback(
    (automationId: string): void => {
      const message = scheduledMessages.find(
        (scheduled) => scheduled.automationId === automationId,
      );
      if (!message?.unsent) {
        void updateAutomationActivity({ id: automationId, enabled: false });
        return;
      }
      const { unsent, workflowPipelineId } = message;
      setScheduledMessageError(null);
      const remove = async (): Promise<string | undefined> => {
        if ('runId' in unsent && unsent.executionId !== undefined) {
          const canceled = await window.pipelines.cancelExecution(
            unsent.executionId,
          );
          return canceled.success
            ? undefined
            : canceled.error || 'Could not cancel scheduled message.';
        }
        const response = await ('runId' in unsent
          ? cancelAutomationRun(unsent.runId)
          : deleteAutomationActivity(
              automationId,
              workflowPipelineId === undefined
                ? undefined
                : { keepPipeline: true },
            ));
        return response.ok
          ? undefined
          : response.error || 'Could not remove scheduled message.';
      };
      void remove()
        .catch((error: unknown) => {
          reportClientAppError(error);
          return 'Could not remove scheduled message.';
        })
        .then((failure) => {
          if (failure) setScheduledMessageError(failure);
        });
    },
    [
      cancelAutomationRun,
      deleteAutomationActivity,
      scheduledMessages,
      updateAutomationActivity,
    ],
  );

  const handleSendScheduledMessageNow = useCallback(
    (automationId: string): void => {
      const pending = pendingScheduledSends.current;
      if (pending.has(automationId)) return;
      const activity = automationsActivities.find(
        (entry) => entry.id === automationId,
      );
      pending.add(automationId);
      setRunningScheduledIds(new Set(pending));
      setScheduledMessageError(null);
      void (async (): Promise<void> => {
        try {
          const runResponse = await runAutomationNow(automationId);
          if (!runResponse.ok) {
            setScheduledMessageError(
              runResponse.error || 'Could not send scheduled message now.',
            );
            return;
          }
          if (activity?.enabled && activity.schedule.kind === 'one_time') {
            const updateResponse = await updateAutomationActivity({
              id: automationId,
              enabled: false,
            });
            if (!updateResponse.ok) {
              setScheduledMessageError(
                updateResponse.error || 'Could not consume scheduled message.',
              );
            }
          }
        } finally {
          pending.delete(automationId);
          setRunningScheduledIds(new Set(pending));
        }
      })();
    },
    [automationsActivities, runAutomationNow, updateAutomationActivity],
  );

  const handleSaveQueuedMessage = useCallback(
    (
      index: number,
      text: string,
      fileReferences: FileReference[],
      attachmentPaths: string[],
      attachmentPromptContexts: ChatAttachmentPromptContext[] | undefined,
      inputMode: 'typed' | 'voice',
      scheduledSendDraft: { runAt: string } | undefined,
      expected?: QueuedChatMessage,
      localAccountEpoch?: number,
    ): void => {
      if (!ownsLocalSend(localAccountEpoch)) return;
      if (!scheduledSendDraft) {
        setScheduledMessageError(null);
        saveEditedQueuedMessage(
          index,
          text,
          fileReferences,
          attachmentPaths,
          attachmentPromptContexts,
          inputMode,
          undefined,
          tabTarget ?? undefined,
          expected,
        );
        return;
      }
      const action = buildSessionPromptAction(
        null,
        text,
        fileReferences,
        attachmentPaths,
        attachmentPromptContexts,
        inputMode,
      );
      if (!action) {
        setScheduledMessageError('Could not schedule message.');
        return;
      }
      setScheduledMessageError(null);
      if (!expected || !tabTarget) return;
      const composerOwner =
        localAccountEpoch === undefined
          ? undefined
          : useWorkspaceContextStore.getState().identityGeneration;
      if (composerOwner === null) return;
      void createAutomationActivity({
        composerOwner,
        name: 'Scheduled message',
        schedule: {
          kind: 'one_time',
          runAt: scheduledSendDraft.runAt,
          timezone: 'local',
        },
        action,
      }).then((response) => {
        if (!ownsLocalSend(localAccountEpoch)) return;
        if (response.ok) {
          setScheduledMessageError(null);
          clearQueuedMessage(index, tabTarget, expected);
          return;
        }
        setScheduledMessageError(
          response.error || 'Could not schedule message.',
        );
      });
    },
    [
      buildSessionPromptAction,
      createAutomationActivity,
      clearQueuedMessage,
      saveEditedQueuedMessage,
      tabTarget,
    ],
  );

  const handleSaveScheduledMessage = useCallback(
    (
      automationId: string,
      text: string,
      fileReferences: FileReference[],
      attachmentPaths: string[],
      attachmentPromptContexts: ChatAttachmentPromptContext[] | undefined,
      inputMode: 'typed' | 'voice',
      scheduledSendDraft: { runAt: string } | undefined,
      _expected?: QueuedChatMessage,
      localAccountEpoch?: number,
    ): void => {
      const activity = automationsActivities.find(
        (entry) => entry.id === automationId,
      );
      if (!activity || activity.action.type !== 'worktree_session_prompt') {
        return;
      }
      const targetAction = activity.action;
      const action = buildSessionPromptAction(
        activity,
        text,
        fileReferences,
        attachmentPaths,
        attachmentPromptContexts,
        inputMode,
      );
      if (!action) return;

      if (!scheduledSendDraft) {
        const context = useWorkspaceContextStore.getState();
        const account = context.messageOwner ?? context.displayedOwner;
        if (localAccountEpoch !== undefined && !account) {
          setScheduledMessageError(
            'Wait for your account to load before sending this scheduled message.',
          );
          return;
        }
        if (!tabTarget || !ownsLocalSend(localAccountEpoch)) return;
        const key = account && scheduleWarningKey(account, tabTarget);
        const id = newComposerMessageId();
        const keepEdit = (): void => {
          useChatStore.getState().keepUnsavedQueuedEdit({
            worktreeKey: `${tabTarget.projectId}/${tabTarget.worktreeId}`,
            chatId: tabTarget.chatId,
            id,
            text,
            fileReferences,
            attachments: attachmentMetasFromPaths(
              attachmentPaths,
              attachmentPromptContexts,
            ),
            localAccountEpoch,
          });
        };
        let attempted = false;
        const warn = (): void => {
          if (!attempted) keepEdit();
          if (key) setScheduleWarning(key, true);
          else setScheduledMessageError(SCHEDULE_WARNING);
        };
        if (key) setScheduleWarning(key, false);
        setEditingScheduledId(null);
        void sendEditedSchedule(
          localAccountEpoch,
          activity.updatedAt,
          (enabled, expectedUpdatedAt, composerOwner) =>
            updateAutomationActivity({
              id: automationId,
              enabled,
              expectedUpdatedAt,
              composerOwner,
            }),
          () => {
            attempted = true;
            return dispatchEditedSchedule(
              (options) =>
                sendMessage(
                  text,
                  fileReferences.length > 0 ? fileReferences : undefined,
                  {
                    projectId: targetAction.workspaceId,
                    worktreeId: targetAction.worktreeId,
                    chatId: targetAction.chatId,
                  },
                  inputMode,
                  {
                    ...options,
                    writtenByPerson: true,
                    userMessageId: id,
                    localAccountEpoch,
                    ...(attachmentPaths.length > 0 ? { attachmentPaths } : {}),
                    ...(attachmentPromptContexts
                      ? { attachmentPromptContexts }
                      : {}),
                  },
                ),
              keepEdit,
              warn,
            );
          },
          warn,
        );
        return;
      }

      if (!ownsLocalSend(localAccountEpoch)) return;
      const composerOwner =
        localAccountEpoch === undefined
          ? undefined
          : useWorkspaceContextStore.getState().identityGeneration;
      if (composerOwner === null) return;
      void updateAutomationActivity({
        id: automationId,
        expectedUpdatedAt: activity.updatedAt,
        composerOwner,
        schedule: {
          kind: 'one_time',
          runAt: scheduledSendDraft.runAt,
          timezone: 'local',
        },
        action,
      }).then((response) => {
        if (response.ok && ownsLocalSend(localAccountEpoch)) {
          setEditingScheduledId(null);
        }
      });
    },
    [
      automationsActivities,
      buildSessionPromptAction,
      sendMessage,
      tabTarget,
      updateAutomationActivity,
    ],
  );

  return {
    selectedWorktree: resolvedWorktree,
    tabExists,
    isActiveTab,
    transcript,
    composerTab,
    interfaceContext,
    claudeTerminalRuntime,
    claudeTerminalTurnState,
    claudeTerminalActiveTurn,
    terminalBusy,
    isClaudeCodeChatMode,
    chatActiveTabReport,
    scheduledMessages,
    editingScheduledId,
    setEditingScheduledId,
    runningScheduledIds,
    scheduledMessageError: checkSchedule
      ? SCHEDULE_WARNING
      : scheduledMessageError,
    handleResetToPoint,
    handleClearQueuedMessage,
    handleForceQueuedMessage,
    handleEditQueuedMessage,
    handleSaveQueuedMessage,
    handleSaveScheduledMessage,
    handleClearScheduledMessage,
    handleSendScheduledMessageNow,
  };
}
