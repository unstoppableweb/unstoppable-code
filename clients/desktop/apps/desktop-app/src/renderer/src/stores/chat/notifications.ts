import {
  CHAT_LABEL,
  ORCHESTRATOR_LABEL,
  UNNAMED_BOT_LABEL,
  chatTabLabel,
} from '@canopy/protocol';
import { worktreeNameFromId } from '@canopy/protocol/worktree-branch-names';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { botChatName } from './bot-chat-names';
import {
  getUnreadChatFallbackMessage,
  getUnreadChatLabel,
  type UnreadChatToastReason,
} from '@canopy/ui-shared/lib';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type AgentProviderType,
  type WorktreeSelection,
} from '@canopy/desktop-shared/types';
import { canNavigateToWorktreeFromSidebarItems } from '@/lib/worktreeNavigation';
import { worktreeNameForId } from '@/lib/worktreeNameForId';
import {
  isPairedComputerId,
  parseAuthorityQualifiedId,
} from '@canopy/protocol/authority-qualified-id';
import { pairedSidebarStore } from '@/paired-computers/paired-computers-sidebar-store';
import { canOpenPairedComputerTask } from '@/stores/oneWindowStore';
import { pairedAccountGeneration } from './paired-computer/account-generation';
import { isCoworkChatTarget } from '@/lib/cowork';
import {
  maybeFireOsNotification,
  shouldShowInAppNotification,
} from '@/lib/osNotifications';
import { requestChatPanelReveal } from '@/lib/chatPanelReveal';
import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import { useCodeReviewStore } from '../codeReviewStore';
import { useGitHubStore } from '../githubStore';
import type { ToastMeta } from '../toastStore';
import {
  isScopedNotificationDeliverable,
  type ScopedNotificationDescriptor,
} from '../spaceNotificationStore';
import { useNavigationStore } from '../navigationStore';
import { useProjectsStore } from '../projectsStore';
import { isStandaloneChatArchiveOverlayOpen } from '../standaloneChatVisibility';
import { isMainContentCovered } from '../mainContentCover';
import { CLAUDE_UNREAD_CHAT_NOTIFICATION_DELAY_MS } from './constants';
import {
  WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT,
  type ChatTab,
  type WorktreeChatOpenArchiveTranscriptDetail,
} from './types';
import { worktreeKey } from './utils';
import { __chatStoreSurface, canReceiveWorktreeChatActivity } from './surface';
import { isChatAgentResponseEvent } from './unread-previews';
import { isBotChatSeen } from '@/lib/bots/bot-chat-seen';
import { isNewResponseTurnEventData } from './turn-events';
import { tagStatusWrite } from './runtime-divergence';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import {
  findPlanExploreTarget,
  isVisiblePlanExploreChat,
} from './plan-explore-registry';
import {
  findCodeReviewTarget,
  isVisibleCodeReviewChat,
} from './code-review-registry';
import { waitForWorktreeHydration } from './hydration';
import { chatStoreApi } from './store-ref';

export type { UnreadChatToastReason };

export interface UnreadChatToastOptions {
  projectId: string;
  worktreeId: string;
  chatId: string;
  chatTitle?: string;
  reason: UnreadChatToastReason;
  agentResponsePreview?: string;
  providerType?: AgentProviderType;
  requireUnreadBeforeDelivery?: boolean;
  openArchivedTranscript?: boolean;
  failed?: boolean;
  occurredAt?: number;
  pairedAccountGeneration?: number;
}

export function chatNotificationScope(
  options: UnreadChatToastOptions,
): ScopedNotificationDescriptor | undefined {
  if (isBotProjectId(options.projectId)) return undefined;
  const target =
    options.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID
      ? findPlanExploreTarget(options.worktreeId)
      : options.projectId === CODE_REVIEW_CHAT_PROJECT_ID
        ? findCodeReviewTarget(options.worktreeId)
        : { projectId: options.projectId, worktreeId: options.worktreeId };
  if (!target) return undefined;
  return {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    eventClass:
      options.reason === 'activity'
        ? options.failed === true
          ? 'failure'
          : 'routine'
        : 'attention',
    ...(options.occurredAt === undefined
      ? {}
      : { occurredAt: options.occurredAt }),
  };
}

function withOccurrenceTime(
  options: UnreadChatToastOptions,
): UnreadChatToastOptions {
  return raisedUnderCurrentAccount(
    options.occurredAt === undefined
      ? { ...options, occurredAt: Date.now() }
      : options,
  );
}

function raisedUnderCurrentAccount<T extends WorktreeChatNavigationTarget>(
  target: T,
): T {
  return isPairedComputerId(target.projectId) &&
    target.pairedAccountGeneration === undefined
    ? { ...target, pairedAccountGeneration: pairedAccountGeneration() }
    : target;
}

const delayedClaudeUnreadChatNotificationTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

registerPairedTeardown('delayed unread notifications', (drops) => {
  for (const [key, timer] of delayedClaudeUnreadChatNotificationTimers)
    if (drops(key.slice(key.indexOf(':') + 1))) {
      clearTimeout(timer);
      delayedClaudeUnreadChatNotificationTimers.delete(key);
    }
});

export function getDelayedClaudeUnreadChatNotificationKey(
  kind: 'toast' | 'os',
  options: UnreadChatToastOptions,
): string {
  return `${kind}:${options.projectId}/${options.worktreeId}/${options.chatId}:${options.reason}`;
}

export function isClaudeTerminalBusyForUnreadNotification(
  tab: ChatTab,
): boolean {
  return (
    tab.claudeTerminal?.turnState === 'starting' ||
    tab.claudeTerminal?.turnState === 'running' ||
    tab.claudeTerminal?.turnState === 'cleaning_up'
  );
}

export function isUnreadChatActivityStillStoppedAndUnread(
  options: UnreadChatToastOptions,
): boolean {
  const key = `${options.projectId}/${options.worktreeId}`;
  const state = chatStoreApi().getState();
  const tab = state.worktreeChats[key]?.tabs.find(
    (entry) => entry.id === options.chatId,
  );

  if (tab) {
    return (
      tab.unread === true &&
      tab.status !== 'streaming' &&
      tab.queuedMessages.length === 0 &&
      tab.forceQueuedMessageCancelPending !== true &&
      !isClaudeTerminalBusyForUnreadNotification(tab)
    );
  }

  return (
    state.archivedChats[key]?.some(
      (summary) => summary.chatId === options.chatId && summary.unread === true,
    ) === true
  );
}

export function shouldDelayClaudeUnreadChatNotification(
  options: UnreadChatToastOptions,
): boolean {
  return (
    options.providerType === 'claude' &&
    options.reason === 'activity' &&
    options.requireUnreadBeforeDelivery === true
  );
}

export function scheduleDelayedClaudeUnreadChatNotification(
  kind: 'toast' | 'os',
  options: UnreadChatToastOptions,
  deliver: () => void,
): void {
  const key = getDelayedClaudeUnreadChatNotificationKey(kind, options);
  const existing = delayedClaudeUnreadChatNotificationTimers.get(key);
  if (existing) {
    clearTimeout(existing);
  }

  const timer = setTimeout(() => {
    delayedClaudeUnreadChatNotificationTimers.delete(key);
    if (isUnreadChatActivityStillStoppedAndUnread(options)) {
      deliver();
    }
  }, CLAUDE_UNREAD_CHAT_NOTIFICATION_DELAY_MS);
  delayedClaudeUnreadChatNotificationTimers.set(key, timer);
}

export function cancelDelayedUnreadChatNotificationsForWorktree(
  projectId: string,
  worktreeId: string,
): void {
  const prefixes = [
    `toast:${projectId}/${worktreeId}/`,
    `os:${projectId}/${worktreeId}/`,
  ];
  delayedClaudeUnreadChatNotificationTimers.forEach((timer, key) => {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      clearTimeout(timer);
      delayedClaudeUnreadChatNotificationTimers.delete(key);
    }
  });
}

export function reinstateStaleSessionOnAgentResponse(
  tab: ChatTab,
  data: Record<string, unknown>,
  options?: { canonicalStatus?: boolean },
): ChatTab {
  if (!tab.staleSessionDetected || !isChatAgentResponseEvent(data)) {
    return tab;
  }

  const sdkSessionId = tab.sdkSessionId ?? tab.staleSessionResumeId;
  if (options?.canonicalStatus !== true) {
    tagStatusWrite(tab.id, 'stale-session');
  }

  return {
    ...tab,
    ...(options?.canonicalStatus === true
      ? {}
      : { status: 'streaming' as const, error: null }),
    readOnly: undefined,
    staleSessionDetected: undefined,
    staleSessionResumeId: undefined,
    lastTurnWasResumeAttempt: undefined,
    cancelRequestedByUser: undefined,
    ...(sdkSessionId ? { sdkSessionId } : {}),
  };
}

export function clearUnreadOnResumedTurn(
  tab: ChatTab,
  data: Record<string, unknown>,
): ChatTab {
  if (tab.unread !== true || !isNewResponseTurnEventData(data)) {
    return tab;
  }

  return { ...tab, unread: false };
}

export function getVisibleWorktreeKey(
  selection: WorktreeSelection | null,
): string | null {
  if (
    !selection ||
    isMainContentCovered() ||
    useNavigationStore.getState().settingsOpen
  ) {
    return null;
  }

  if (isCoworkChatTarget(selection.projectId)) {
    return useNavigationStore.getState().activePage === 'chat' &&
      !isStandaloneChatArchiveOverlayOpen()
      ? worktreeKey(selection)
      : null;
  }

  if (useNavigationStore.getState().activePage !== 'main') {
    return null;
  }

  return worktreeKey(selection);
}

export function tabHasReviewAttention(tab: ChatTab): boolean {
  return (
    tab.pendingPlanExit !== undefined ||
    (tab.trackedPlanId !== undefined &&
      tab.trackedPlanReviewStatus === 'pending')
  );
}

export function tabNeedsVisibleAcknowledgement(tab: ChatTab): boolean {
  return (
    tab.unread === true ||
    (tab.attentionDismissedAt === undefined && tabHasReviewAttention(tab))
  );
}

export function tabsStillNeedAttention(tabs: ChatTab[]): boolean {
  return tabs.some(
    (tab) =>
      tab.unread === true ||
      (tab.attentionDismissedAt === undefined && tabHasReviewAttention(tab)),
  );
}

function sentenceStart(name: string): string {
  return name === UNNAMED_BOT_LABEL ? 'A Bot' : name;
}

export function getUnreadChatToastContext(
  options: UnreadChatToastOptions,
  { includeWorktreeName = true }: { includeWorktreeName?: boolean } = {},
): {
  project:
    | ReturnType<typeof useProjectsStore.getState>['projects'][number]
    | undefined;
  worktreeName: string;
  message: string;
} {
  const tab = chatStoreApi()
    .getState()
    .worktreeChats[
      worktreeKey({
        projectId: options.projectId,
        worktreeId: options.worktreeId,
      })
    ]?.tabs.find((entry) => entry.id === options.chatId);
  const chatTitle = tab ? chatTabLabel(tab) : options.chatTitle;
  if (isBotProjectId(options.projectId)) {
    const botName = botChatName(options.projectId);
    const chatLabel = getUnreadChatLabel(chatTitle);
    const message = options.agentResponsePreview
      ? `${sentenceStart(botName)}${chatLabel}: ${options.agentResponsePreview}`
      : getUnreadChatFallbackMessage({
          reason: options.reason,
          chatLabel,
          worktreeName: botName,
          isAppAdvisor: options.projectId === APP_ADVISOR_PROJECT_ID,
        });
    return { project: undefined, worktreeName: botName, message };
  }

  if (options.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    const target = findPlanExploreTarget(options.worktreeId);
    const projects = useProjectsStore.getState().projects;
    const planProject = target
      ? projects.find((entry) => entry.id === target.projectId)
      : undefined;
    const worktreeName =
      target === null
        ? worktreeNameFromId(options.worktreeId)
        : worktreeNameForId({
            projects,
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            liveName: (row) => row.branchName,
          });
    const lead = includeWorktreeName
      ? `${worktreeName} · Plan chat`
      : 'Plan chat';
    const message = options.agentResponsePreview
      ? `${lead}: ${options.agentResponsePreview}`
      : `${lead} finished`;
    return { project: planProject, worktreeName, message };
  }

  if (options.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    const target = findCodeReviewTarget(options.worktreeId);
    const projects = useProjectsStore.getState().projects;
    const reviewProject = target
      ? projects.find((entry) => entry.id === target.projectId)
      : undefined;
    const worktreeName =
      target === null
        ? worktreeNameFromId(options.worktreeId)
        : worktreeNameForId({
            projects,
            projectId: target.projectId,
            worktreeId: target.worktreeId,
            liveName: (row) => row.branchName,
          });
    const lead = includeWorktreeName
      ? `${worktreeName} · Review chat`
      : 'Review chat';
    const message = options.agentResponsePreview
      ? `${lead}: ${options.agentResponsePreview}`
      : `${lead} finished`;
    return { project: reviewProject, worktreeName, message };
  }

  if (isCoworkChatTarget(options.projectId)) {
    const coworkProject = useProjectsStore
      .getState()
      .projects.find((entry) => entry.id === options.projectId);
    const trimmedTitle = chatTitle?.trim();
    const entryName = trimmedTitle || coworkProject?.name || CHAT_LABEL;
    const coworkChatLabel =
      trimmedTitle && trimmedTitle !== entryName
        ? getUnreadChatLabel(chatTitle)
        : '';
    const lead = includeWorktreeName
      ? `${entryName}${coworkChatLabel}`
      : coworkChatLabel.slice(2);
    const message = options.agentResponsePreview
      ? lead
        ? `${lead}: ${options.agentResponsePreview}`
        : options.agentResponsePreview
      : getUnreadChatFallbackMessage({
          reason: options.reason,
          chatLabel: coworkChatLabel,
          worktreeName: includeWorktreeName ? entryName : undefined,
          isAppAdvisor: false,
        });
    return { project: coworkProject, worktreeName: entryName, message };
  }

  const projects = useProjectsStore.getState().projects;
  const project = projects.find((entry) => entry.id === options.projectId);
  const worktreeName = isPairedComputerId(options.worktreeId)
    ? (pairedTaskBranch(options) ?? CHAT_LABEL)
    : worktreeNameForId({
        projects,
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        liveName: (row) => row.branchName,
      });
  const chatLabel = getUnreadChatLabel(chatTitle);
  const lead = includeWorktreeName
    ? `${worktreeName}${chatLabel}`
    : chatLabel.slice(2);
  const message = options.agentResponsePreview
    ? lead
      ? `${lead}: ${options.agentResponsePreview}`
      : options.agentResponsePreview
    : getUnreadChatFallbackMessage({
        reason: options.reason,
        chatLabel,
        worktreeName: includeWorktreeName ? worktreeName : undefined,
        isAppAdvisor: false,
      });

  return { project, worktreeName, message };
}

function pairedTaskBranch(
  target: Pick<UnreadChatToastOptions, 'projectId' | 'worktreeId'>,
): string | undefined {
  const project = parseAuthorityQualifiedId(target.projectId);
  const task = parseAuthorityQualifiedId(target.worktreeId);
  if (task?.authority.kind !== 'paired-computer' || project === null)
    return undefined;
  return pairedSidebarStore
    .getState()
    .computers.get(task.authority.deviceId)
    ?.structure?.tasks.find(
      (candidate) =>
        candidate.localId === task.localId &&
        candidate.workspaceLocalId === project.localId,
    )?.branch;
}

export interface WorktreeChatNavigationTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  openArchivedTranscript?: boolean;
  pairedAccountGeneration?: number;
}

export async function navigateToWorktreeChat(
  target: WorktreeChatNavigationTarget,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const accountGeneration =
    target.pairedAccountGeneration ?? pairedAccountGeneration();
  if (
    !isCurrent() ||
    (isPairedComputerId(target.projectId) &&
      accountGeneration !== pairedAccountGeneration()) ||
    !canNavigateToWorktreeFromSidebarItems(
      useProjectsStore.getState().projects,
      target.projectId,
      target.worktreeId,
      useProjectsStore.getState().hasHydratedProjects,
    )
  ) {
    return;
  }

  dismissPageLikeViewers();
  useNavigationStore.getState().navigate('main');
  await chatStoreApi()
    .getState()
    .loadTabsForTarget(target.projectId, target.worktreeId);
  await waitForWorktreeHydration(
    worktreeKey({ projectId: target.projectId, worktreeId: target.worktreeId }),
  );
  if (
    !isCurrent() ||
    (isPairedComputerId(target.projectId) &&
      (!canOpenPairedComputerTask(target.projectId) ||
        pairedAccountGeneration() !== accountGeneration))
  )
    return;
  chatStoreApi().getState().selectWorktree(target.projectId, target.worktreeId);
  if (target.openArchivedTranscript) {
    const detail: WorktreeChatOpenArchiveTranscriptDetail = {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
    };
    requestAnimationFrame(() => {
      window.dispatchEvent(
        new CustomEvent(WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT, {
          detail,
        }),
      );
    });
    return;
  }
  chatStoreApi().getState().switchTab(target.chatId);
  requestChatPanelReveal(target.projectId, target.worktreeId, target.chatId);
}

export async function navigateToUnreadChat(
  options: WorktreeChatNavigationTarget,
): Promise<void> {
  if (isBotProjectId(options.projectId)) {
    const botId = botIdForProjectId(options.projectId);
    try {
      await window.api.appAdvisor.openWindow({
        ...(botId === null || botId === APP_ADVISOR_BOT_ID ? {} : { botId }),
        chatId: options.chatId,
        focus: true,
        focusComposer: true,
      });
    } catch (error) {
      reportClientAppError(error);
    }
    return;
  }

  if (options.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    const target = findPlanExploreTarget(options.worktreeId);
    if (!target) {
      return;
    }
    const { openTrackedPlan } = await import('@/lib/plans/open-tracked-plan');
    await openTrackedPlan({ ...target, planId: options.worktreeId });
    return;
  }

  if (options.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    const target = findCodeReviewTarget(options.worktreeId);
    if (!target) {
      return;
    }
    useNavigationStore.getState().navigate('main');
    chatStoreApi()
      .getState()
      .selectWorktree(target.projectId, target.worktreeId);
    void useCodeReviewStore.getState().openCodeReview({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
    });
    return;
  }

  if (isCoworkChatTarget(options.projectId)) {
    const { useStandaloneChatStore } = await import('../standaloneChatStore');
    await useStandaloneChatStore
      .getState()
      .openWorkEntryFromSidebar(options.projectId, options.worktreeId);
    useNavigationStore.getState().navigate('chat');
    if (options.openArchivedTranscript) {
      const detail: WorktreeChatOpenArchiveTranscriptDetail = {
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        chatId: options.chatId,
      };
      requestAnimationFrame(() => {
        window.dispatchEvent(
          new CustomEvent(WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT, {
            detail,
          }),
        );
      });
      return;
    }
    chatStoreApi().getState().switchTab(options.chatId, {
      projectId: options.projectId,
      worktreeId: options.worktreeId,
    });
    requestChatPanelReveal(
      options.projectId,
      options.worktreeId,
      options.chatId,
    );
    return;
  }

  await navigateToWorktreeChat(options);
}

export function mainWindowRaisesBotAlerts(): boolean {
  const navigation = useNavigationStore.getState();
  return (
    navigation.appAdvisorMainWindowOpen &&
    !(navigation.appAdvisorOpen && navigation.appAdvisorLayout === 'full')
  );
}

function alertBelongsToOtherWindow(projectId: string): boolean {
  if (__chatStoreSurface === 'app-advisor') return mainWindowRaisesBotAlerts();
  return isBotProjectId(projectId) && !mainWindowRaisesBotAlerts();
}

interface AlertSchedule {
  mainWindowOpen: boolean;
  mainWindowDownCount: number;
}

function captureAlertSchedule(): AlertSchedule {
  const navigation = useNavigationStore.getState();
  return {
    mainWindowOpen: navigation.appAdvisorMainWindowOpen,
    mainWindowDownCount: navigation.appAdvisorMainWindowDownCount,
  };
}

function raisesDelayedAlertHere(
  projectId: string,
  scheduled: AlertSchedule,
): boolean {
  if (!alertBelongsToOtherWindow(projectId)) return true;
  if (__chatStoreSurface !== 'app-advisor') return false;
  return (
    !scheduled.mainWindowOpen ||
    useNavigationStore.getState().appAdvisorMainWindowDownCount !==
      scheduled.mainWindowDownCount
  );
}

export function showUnreadChatToast(options: UnreadChatToastOptions): void {
  if (alertBelongsToOtherWindow(options.projectId)) return;
  deliverUnreadChatToast(options);
}

function deliverUnreadChatToast(options: UnreadChatToastOptions): void {
  if (!canReceiveWorktreeChatActivity(options.projectId, options.worktreeId)) {
    return;
  }

  if (
    isVisiblePlanExploreChat(options.projectId, options.worktreeId) ||
    isVisibleCodeReviewChat(options.projectId, options.worktreeId)
  ) {
    return;
  }

  if (!shouldShowInAppNotification('Chat')) {
    deliverChatActivityNotification(options);
    return;
  }

  const { message } = getUnreadChatToastContext(options, {
    includeWorktreeName: false,
  });
  const { message: osNotificationBody } = getUnreadChatToastContext(options);
  const { meta, onClick } = getChatToastAttribution(options);
  const notificationScope = chatNotificationScope(options);
  useGitHubStore.getState().addToast(message, 'info', onClick, {
    category: 'Chat',
    ...meta,
    ...(osNotificationBody === message ? {} : { osNotificationBody }),
    ...(notificationScope ? { notificationScope } : {}),
    ...(isChatTurnCompletion(options) ? { agentCompletion: true } : {}),
  });
}

function isChatTurnCompletion(options: UnreadChatToastOptions): boolean {
  return options.reason === 'activity' && !isBotProjectId(options.projectId);
}

export function getChatToastAttribution(target: WorktreeChatNavigationTarget): {
  meta: ToastMeta;
  onClick: () => void;
} {
  const raised = raisedUnderCurrentAccount(target);
  const onClick = (): void => {
    void navigateToUnreadChat(raised);
  };
  if (isBotProjectId(target.projectId)) {
    const botName = botChatName(target.projectId);
    return {
      meta:
        target.projectId === APP_ADVISOR_PROJECT_ID &&
        botName === ORCHESTRATOR_LABEL
          ? { workspaceName: ORCHESTRATOR_LABEL }
          : { workspaceName: botName, title: sentenceStart(botName) },
      onClick,
    };
  }
  const planExploreTarget =
    target.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID
      ? findPlanExploreTarget(target.worktreeId)
      : null;
  const codeReviewTarget =
    target.projectId === CODE_REVIEW_CHAT_PROJECT_ID
      ? findCodeReviewTarget(target.worktreeId)
      : null;
  const projectId =
    planExploreTarget?.projectId ??
    codeReviewTarget?.projectId ??
    target.projectId;
  const project = useProjectsStore
    .getState()
    .projects.find((entry) => entry.id === projectId);
  return {
    meta: {
      workspaceName: project?.name,
      projectId,
      worktreeId:
        planExploreTarget?.worktreeId ??
        codeReviewTarget?.worktreeId ??
        target.worktreeId,
      chatId: target.chatId,
    },
    onClick,
  };
}

export function maybeShowUnreadChatToast(
  requested: UnreadChatToastOptions,
): void {
  const options = withOccurrenceTime(requested);
  const scheduled = captureAlertSchedule();
  if (shouldDelayClaudeUnreadChatNotification(options)) {
    scheduleDelayedClaudeUnreadChatNotification('toast', options, () => {
      if (raisesDelayedAlertHere(options.projectId, scheduled))
        deliverUnreadChatToast(options);
    });
    return;
  }

  if (!alertBelongsToOtherWindow(options.projectId))
    deliverUnreadChatToast(options);
}

export function fireChatActivityNotification(
  options: UnreadChatToastOptions,
): void {
  if (alertBelongsToOtherWindow(options.projectId)) return;
  deliverChatActivityNotification(options);
}

function deliverChatActivityNotification(
  options: UnreadChatToastOptions,
): void {
  if (
    (isVisiblePlanExploreChat(options.projectId, options.worktreeId) ||
      isVisibleCodeReviewChat(options.projectId, options.worktreeId)) &&
    typeof document !== 'undefined' &&
    document.hasFocus()
  ) {
    return;
  }

  const notificationScope = chatNotificationScope(options);
  if (notificationScope && !isScopedNotificationDeliverable(notificationScope))
    return;

  const isBotToast = isBotProjectId(options.projectId);
  const { message: body } = getUnreadChatToastContext(options);
  const raised = raisedUnderCurrentAccount(options);

  maybeFireOsNotification({
    title: isBotToast
      ? sentenceStart(botChatName(options.projectId))
      : CHAT_LABEL,
    body,
    category: 'Chat',
    ...(isBotToast
      ? {
          visible: isBotChatSeen(options.projectId, options.worktreeId, {
            chatId: options.chatId,
            scope:
              chatStoreApi().getState().worktreeChats[
                worktreeKey({
                  projectId: options.projectId,
                  worktreeId: options.worktreeId,
                })
              ],
          }),
        }
      : {
          projectId: options.projectId,
          worktreeId: options.worktreeId,
          chatId: options.chatId,
        }),
    onClick: (): void => {
      void navigateToUnreadChat(raised);
    },
    ...(isChatTurnCompletion(options) ? { agentCompletion: true } : {}),
  });
}

export function maybeFireChatActivityNotification(
  requested: UnreadChatToastOptions,
): void {
  const options = withOccurrenceTime(requested);
  const scheduled = captureAlertSchedule();
  if (shouldDelayClaudeUnreadChatNotification(options)) {
    scheduleDelayedClaudeUnreadChatNotification('os', options, () => {
      if (raisesDelayedAlertHere(options.projectId, scheduled)) {
        deliverChatActivityNotification(options);
      }
    });
    return;
  }

  if (!alertBelongsToOtherWindow(options.projectId))
    deliverChatActivityNotification(options);
}
