// Unread-chat toasts, OS notifications, and delayed Claude unread
// notification scheduling. Owns the delayed-notification timer registry.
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
import { isMainContentCoveredByAppAdvisorDock } from '../appAdvisorDockCover';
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
  /**
   * The chat auto-archives once its turn finishes, so by the time the user
   * clicks the toast it is no longer a live tab. Route the click to the archive
   * transcript viewer in the owning worktree instead of `switchTab`.
   */
  openArchivedTranscript?: boolean;
  /** The turn ended in an error rather than completing (activity only). */
  failed?: boolean;
  /**
   * Local time the triggering occurrence happened. Stamped when delivery is
   * first requested, so a delayed delivery is judged against the space's
   * notification choice at the time the work happened, not when it fires.
   */
  occurredAt?: number;
  /** See {@link WorktreeChatNavigationTarget.pairedAccountGeneration}. */
  pairedAccountGeneration?: number;
}

/**
 * The originating space and typed meaning of a chat notification (CAN-3615).
 * Questions and plans awaiting review need the user; a finished turn is
 * routine unless it failed. Bot chats belong to no space.
 * Plan-explore and code-review chats count toward their real worktree.
 */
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
  // A synthetic scope whose real worktree is gone has no space to consult.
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

/**
 * Records which account a paired computer's chat notification was raised
 * under (CAN-8042), so a click after another account signed in opens nothing.
 */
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

// A pending delivery would raise a paired chat's notice after its access
// ended (CAN-8042). Keys read `kind:projectId/…`.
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

/**
 * An agent response proves a session the renderer marked stale is alive.
 * `canonicalStatus` is set for revisioned scopes, where canonical runtime
 * already projects the tab's status and error; only legacy scopes write them.
 */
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
  // The docked Orchestrator page and Settings cover whichever page is open;
  // the chat under them stays mounted but is out of view.
  if (
    !selection ||
    isMainContentCoveredByAppAdvisorDock() ||
    useNavigationStore.getState().settingsOpen
  ) {
    return null;
  }

  // Cowork chats render on the 'chat' page: the selected work entry's chats
  // are the on-screen set there. The Code-page chat-panel visibility pref
  // below does not apply to the cowork panel grid.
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

/**
 * "a Bot" reads "A Bot" where it starts a title or a sentence. A Bot's own
 * name is user-authored and shows as written.
 */
function sentenceStart(name: string): string {
  return name === UNNAMED_BOT_LABEL ? 'A Bot' : name;
}

export function getUnreadChatToastContext(
  options: UnreadChatToastOptions,
  {
    // The in-app toast's headline already names the worktree; an OS
    // notification has no such headline, so its body keeps the branch.
    includeWorktreeName = true,
  }: { includeWorktreeName?: boolean } = {},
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
  // Name the chat as its tab does: a rename, then the generated description,
  // then the raw title callers pass.
  const chatTitle = tab ? chatTabLabel(tab) : options.chatTitle;
  if (isBotProjectId(options.projectId)) {
    // A custom Bot's chat names that Bot, not the Orchestrator (CAN-8615).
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
    // Approximate the work-entry row title (derived main-side from the
    // latest chat's label) without importing the standalone store — the
    // completing chat is that "latest chat" in practice. Skip the chat label
    // when it would just repeat the entry name.
    const trimmedTitle = chatTitle?.trim();
    const entryName = trimmedTitle || coworkProject?.name || CHAT_LABEL;
    const coworkChatLabel =
      trimmedTitle && trimmedTitle !== entryName
        ? getUnreadChatLabel(chatTitle)
        : '';
    // The in-app headline names the entry, as it names a worktree.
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
  // A paired computer's task is never in this computer's projects store, and
  // its qualified id names no branch, and names a computer.
  const worktreeName = isPairedComputerId(options.worktreeId)
    ? (pairedTaskBranch(options) ?? CHAT_LABEL)
    : worktreeNameForId({
        projects,
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        liveName: (row) => row.branchName,
      });
  const chatLabel = getUnreadChatLabel(chatTitle);
  // Without the branch, the chat title leads (dropping the label's `: `).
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

/** A paired task's branch, from its computer's last snapshot (CAN-8042). */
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

/** Target for {@link navigateToWorktreeChat}. */
export interface WorktreeChatNavigationTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  /**
   * The chat is archived — open the read-only archive transcript viewer for it
   * instead of switching to a (nonexistent) live tab.
   */
  openArchivedTranscript?: boolean;
  /**
   * A paired computer's chat only: the paired account generation its
   * notification was raised under. Navigation refuses it once that changed.
   */
  pairedAccountGeneration?: number;
}

/**
 * Navigate to a worktree chat: select its worktree on the main page, then
 * either switch to the live tab (revealing its panel) or dispatch the archive
 * transcript request for an archived chat. Guarded against non-existent /
 * unhydrated worktrees. Shared by the unread-chat toast and the unified command
 * palette so both stay behaviorally identical.
 */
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

  // Explicit navigation to a live worktree chat dismisses the page-like
  // archived viewer (programmatic activations must not, so this lives on the
  // navigation helpers rather than the selectWorktree funnel).
  dismissPageLikeViewers();
  useNavigationStore.getState().navigate('main');
  await chatStoreApi()
    .getState()
    .loadTabsForTarget(target.projectId, target.worktreeId);
  await waitForWorktreeHydration(
    worktreeKey({ projectId: target.projectId, worktreeId: target.worktreeId }),
  );
  // The one-window switch may have gone off while the tabs loaded: then a
  // paired computer's task opens nowhere.
  if (
    !isCurrent() ||
    (isPairedComputerId(target.projectId) &&
      (!canOpenPairedComputerTask(target.projectId) ||
        pairedAccountGeneration() !== accountGeneration))
  )
    return;
  chatStoreApi().getState().selectWorktree(target.projectId, target.worktreeId);
  if (target.openArchivedTranscript) {
    // Auto-archived chat: it is no longer a live tab, so ask the tab bar to
    // open the archive transcript viewer for it. A frame's delay lets the
    // worktree selection settle so the tab bar is mounted for the target.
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
  // Reveal the chat's panel: switchTab clears unread but, when the chat is
  // already this worktree's active tab (it went unread while collapsed), does
  // not change activeTabId, so the panel bridge would not expand it.
  requestChatPanelReveal(target.projectId, target.worktreeId, target.chatId);
}

export async function navigateToUnreadChat(
  options: WorktreeChatNavigationTarget,
): Promise<void> {
  if (isBotProjectId(options.projectId)) {
    // A custom Bot's chat names its Bot, so main finds it in that Bot's
    // workspace, not the Orchestrator's (CAN-8614, CAN-9103). Without a
    // Bot the request names the Orchestrator's chats, as before.
    const botId = botIdForProjectId(options.projectId);
    try {
      await window.api.appAdvisor.openWindow({
        ...(botId === null || botId === APP_ADVISOR_BOT_ID ? {} : { botId }),
        chatId: options.chatId,
        focus: true,
        focusComposer: true,
      });
    } catch (error) {
      // Main refuses a Bot that is deleted or unavailable, or a chat that is
      // none of the Bot's: the click opens nothing (fail closed) and the
      // refusal is recorded, as the Bot window's own opener records it.
      reportClientAppError(error);
    }
    return;
  }

  // A legacy plan chat has no surface of its own: open its plan's Plan panel
  // in the owning worktree instead (the opener navigates there first). The
  // dynamic import breaks the module cycle (the opener reads the chat store).
  if (options.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    const target = findPlanExploreTarget(options.worktreeId);
    if (!target) {
      return;
    }
    const { openTrackedPlan } = await import('@/lib/plans/open-tracked-plan');
    await openTrackedPlan({ ...target, planId: options.worktreeId });
    return;
  }

  // Code-review chats live in the takeover modal, not the worktree chat view.
  // Navigate to the owning worktree, then open the review modal. `worktreeId`
  // here is the composite scope key, so recover the real target from the registry.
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

  // Cowork chats live on the 'chat' page under a work entry, not the
  // worktree view. The dynamic import breaks the module cycle
  // (standaloneChatStore statically imports the chat store), matching how
  // projectsStore reaches it. Mirrors the command palette's cowork open
  // path.
  if (isCoworkChatTarget(options.projectId)) {
    const { useStandaloneChatStore } = await import('../standaloneChatStore');
    await useStandaloneChatStore
      .getState()
      .openWorkEntryFromSidebar(options.projectId, options.worktreeId);
    useNavigationStore.getState().navigate('chat');
    if (options.openArchivedTranscript) {
      // Auto-archived chat: no live tab to switch to — ask the (shared) tab
      // bar to open the archive transcript viewer once selection settles.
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

/**
 * Which window raises a Bot chat's alerts (CAN-8640). Main sends every Bot
 * chat event to both windows, so only one may alert or every toast shows
 * twice. The main window raises them while its page is up: App Advisor
 * floats or docks there, or its own window is closed. App Advisor's own
 * window raises them while it is open, and also once the main window is down
 * (macOS keeps the app running, or its page crashed or reloads). Both windows
 * read the same window state from main, so they agree.
 */
export function mainWindowRaisesBotAlerts(): boolean {
  const navigation = useNavigationStore.getState();
  return (
    navigation.appAdvisorMainWindowOpen &&
    !(navigation.appAdvisorOpen && navigation.appAdvisorLayout === 'full')
  );
}

/**
 * Whether this window leaves an alert to the other window: App Advisor's
 * renderer every alert while the main window raises Bot alerts, and the main
 * window a Bot chat's alert while App Advisor's own window raises them.
 */
function alertBelongsToOtherWindow(projectId: string): boolean {
  if (__chatStoreSurface === 'app-advisor') return mainWindowRaisesBotAlerts();
  return isBotProjectId(projectId) && !mainWindowRaisesBotAlerts();
}

/** The main window's state when a delayed alert was scheduled. */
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

/**
 * Whether this window raises a delayed alert once it is due: the window that
 * raises it then does, so a layout change mid-delay still alerts once.
 * App Advisor's renderer also raises one the main window cannot: a reply that
 * finished while the main page was down never reached it, and a page that
 * goes down mid-delay, even briefly, takes its own pending timer with it.
 */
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

/**
 * A finished turn (successful or failed) in a worktree, Cowork, automation,
 * plan-explore, or code-review chat. Plans and questions wait on the user, and
 * Bot chats are excluded from the notification offer (CAN-4005).
 */
function isChatTurnCompletion(options: UnreadChatToastOptions): boolean {
  return options.reason === 'activity' && !isBotProjectId(options.projectId);
}

/**
 * Attributes a toast to one chat: the toast header names the chat's workspace
 * and links its worktree, and clicking the toast opens the chat. The caller
 * picks the category, which also routes the toast through notification
 * preferences.
 */
export function getChatToastAttribution(target: WorktreeChatNavigationTarget): {
  meta: ToastMeta;
  onClick: () => void;
} {
  const raised = raisedUnderCurrentAccount(target);
  const onClick = (): void => {
    void navigateToUnreadChat(raised);
  };
  if (isBotProjectId(target.projectId)) {
    // No projectId: githubStore titles the OS notification "Orchestrator" only
    // for chat toasts without one. A custom Bot's toast is titled with its
    // own name (CAN-8615).
    const botName = botChatName(target.projectId);
    return {
      meta:
        // CAN-10062: a renamed Orchestrator's toast is titled with its name,
        // as a custom Bot's is.
        target.projectId === APP_ADVISOR_PROJECT_ID &&
        botName === ORCHESTRATOR_LABEL
          ? { workspaceName: ORCHESTRATOR_LABEL }
          : { workspaceName: botName, title: sentenceStart(botName) },
      onClick,
    };
  }
  // Plan-explore and code-review chats live under synthetic scopes, so point
  // the toast's worktree target at the real worktree. This makes the toast
  // navigable (the navigation guard validates against the sidebar) and shows
  // the real worktree branch instead of the raw synthetic id.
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

/**
 * OS notification path for chat turn-completion / plan-ready events. This is
 * used both for standalone OS-notification-only flows and as the fallback when
 * the in-app banner is suppressed. Deliberately does NOT insert a toast:
 * `showUnreadChatToast` remains responsible for that. The central helper
 * suppresses this when the Canopy window is focused AND the user is already
 * looking at the exact chat (same worktreeKey + chatId).
 */
export function fireChatActivityNotification(
  options: UnreadChatToastOptions,
): void {
  if (alertBelongsToOtherWindow(options.projectId)) return;
  deliverChatActivityNotification(options);
}

function deliverChatActivityNotification(
  options: UnreadChatToastOptions,
): void {
  // Mirror active-chat behavior: when a synthetic-scope chat is on screen and
  // the window is focused, suppress the OS ping. When the window is
  // unfocused the user is away, so still notify (as any active chat would).
  // Neither predicate holds today: no surface shows these chats any more.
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
  // A banner clicked after another account signs in opens nothing.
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
