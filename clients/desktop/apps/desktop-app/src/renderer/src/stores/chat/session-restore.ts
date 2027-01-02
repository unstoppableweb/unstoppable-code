import type {
  ChatActiveSessionInfo,
  ChatActiveSessions,
} from '@canopy/desktop-shared/types';
import { SESSION_RESTORE_GRACE_MS } from './constants';
import type { ApprovalRequestEvent } from '@canopy/desktop-shared/types';
import type { ChatState } from './state';
import type { ChatTab, PendingQuestion } from './types';
import { hasPendingQuestionForChat } from './pending-questions';
import { hasPendingApprovalForChat } from './pending-approvals';
import {
  settleRestoredInterruptedMessages,
  hasOpenTurnTimer,
  hasPausedTurnTimer,
  hasRecoverableStreamingState,
  hasUnresolvedToolUse,
  isRestoreTerminalSessionEvent,
} from './event-transforms';
import type { ChildToolLiveness } from '@canopy/agent-transcript';
import {
  selectChildToolLiveness,
  useLiveBackgroundTaskStore,
} from '../liveBackgroundTaskStore';
import { chatStoreApi } from './store-ref';

export function applyStaleSessionTabReplacement(
  state: ChatState,
  args: {
    key: string;
    projectId: string;
    worktreeId: string;
    sourceTabId: string;
    replacementTab: ChatTab;
  },
): ChatState | Partial<ChatState> {
  const currentWc = state.worktreeChats[args.key];
  if (!currentWc) {
    return state;
  }
  const tabs = currentWc.tabs.map((tab) =>
    tab.id === args.sourceTabId
      ? {
          ...tab,
          readOnly: true,
          staleSessionDetected: undefined,
          staleSessionResumeId: undefined,
          sdkSessionId: undefined,
          claudeForkSessionOnNextSend: undefined,
          queuedMessages: [],
          lastTurnWasResumeAttempt: undefined,
        }
      : tab,
  );
  const updated = {
    ...currentWc,
    tabs: [...tabs, args.replacementTab],
    activeTabId: args.replacementTab.id,
  };
  return {
    worktreeChats: {
      ...state.worktreeChats,
      [args.key]: updated,
    },
  };
}

export function shouldPreserveStreamingOnRestore(
  tab: ChatTab,
  sessionInfo: ChatActiveSessionInfo | undefined,
  now: number,
): boolean {
  if (!sessionInfo) return false;
  if (!hasRecoverableStreamingState(tab.messages)) return false;
  if (isRestoreTerminalSessionEvent(sessionInfo.lastEventType)) return false;
  return now - sessionInfo.lastActivityAt <= SESSION_RESTORE_GRACE_MS;
}

export function shouldPreserveRecentStreamingActivity(
  tab: ChatTab,
  now: number,
): boolean {
  if (!hasRecoverableStreamingState(tab.messages)) return false;
  const openTurnStartedAt = tab.messages.reduce<number | undefined>(
    (latestStartedAt, message) =>
      message.blocks.reduce<number | undefined>((latest, block) => {
        if (
          block.type !== 'turn_timer' ||
          block.completedAt !== null ||
          typeof block.startedAt !== 'number'
        ) {
          return latest;
        }
        return Math.max(latest ?? block.startedAt, block.startedAt);
      }, latestStartedAt),
    undefined,
  );
  const latestActivityAt =
    typeof tab.lastEventAt === 'number' && openTurnStartedAt !== undefined
      ? Math.max(tab.lastEventAt, openTurnStartedAt)
      : (tab.lastEventAt ?? openTurnStartedAt);
  if (latestActivityAt === undefined) return false;
  return now - latestActivityAt <= SESSION_RESTORE_GRACE_MS;
}

export function shouldPreservePendingAskUserOnRestore(
  tab: ChatTab,
  options:
    | {
        projectId: string;
        worktreeId: string;
        pendingQuestions: Record<string, PendingQuestion>;
      }
    | undefined,
): boolean {
  if (!options) {
    return false;
  }
  return hasPendingQuestionForChat(
    options.pendingQuestions,
    options.projectId,
    options.worktreeId,
    tab.id,
  );
}

export function shouldPreservePendingApprovalOnRestore(
  tab: ChatTab,
  options:
    | {
        projectId: string;
        worktreeId: string;
        pendingApprovals?: Record<string, ApprovalRequestEvent>;
      }
    | undefined,
): boolean {
  if (!options?.pendingApprovals) {
    return false;
  }
  return hasPendingApprovalForChat(
    options.pendingApprovals,
    options.projectId,
    options.worktreeId,
    tab.id,
  );
}

export function hasPendingPromptForLiveTab(
  tab: ChatTab,
  options: {
    projectId: string;
    worktreeId: string;
    pendingQuestions: Record<string, PendingQuestion>;
    pendingApprovals: Record<string, ApprovalRequestEvent>;
  },
): boolean {
  return (
    shouldPreservePendingAskUserOnRestore(tab, options) ||
    shouldPreservePendingApprovalOnRestore(tab, options)
  );
}

export function restoreStreamingTabs(
  tabs: ChatTab[],
  active: ChatActiveSessions,
  hydratedAt: number,
  pendingAskUser?: {
    projectId: string;
    worktreeId: string;
    pendingQuestions: Record<string, PendingQuestion>;
    pendingApprovals?: Record<string, ApprovalRequestEvent>;
  },
): { tabs: ChatTab[]; preservedAnyOnRestore: boolean } {
  const activeSet = new Set(active.activeChatIds);
  const sessionByChatId = new Map(
    (active.sessions ?? []).map((s) => [s.chatId, s]),
  );
  let preservedAnyOnRestore = false;
  const awaitingLiveTasks: string[] = [];
  const nextTabs = tabs.map((tab): ChatTab => {
    if (activeSet.has(tab.id)) {
      if (hasPausedTurnTimer(tab.messages) && !hasOpenTurnTimer(tab.messages)) {
        return { ...tab, status: 'idle', lastEventAt: hydratedAt };
      }
      return { ...tab, status: 'streaming', lastEventAt: hydratedAt };
    }
    if (
      shouldPreserveStreamingOnRestore(
        tab,
        sessionByChatId.get(tab.id),
        hydratedAt,
      )
    ) {
      preservedAnyOnRestore = true;
      return { ...tab, status: 'streaming', lastEventAt: hydratedAt };
    }
    if (
      shouldPreservePendingAskUserOnRestore(tab, pendingAskUser) ||
      shouldPreservePendingApprovalOnRestore(tab, pendingAskUser)
    ) {
      return { ...tab, status: 'idle' as const, lastEventAt: hydratedAt };
    }
    const liveness: ChildToolLiveness = pendingAskUser
      ? selectChildToolLiveness(
          useLiveBackgroundTaskStore.getState(),
          pendingAskUser.projectId,
          pendingAskUser.worktreeId,
          tab.id,
        )
      : { kind: 'unknown' };
    const messages = settleRestoredInterruptedMessages(
      tab.messages,
      hydratedAt,
      {
        liveness,
        codexRootThreadId: tab.sdkSessionId,
      },
    );
    if (liveness.kind === 'unknown' && hasUnresolvedToolUse(messages)) {
      awaitingLiveTasks.push(tab.id);
    }
    return { ...tab, messages };
  });
  if (pendingAskUser && awaitingLiveTasks.length > 0) {
    closeRestoredChildToolsOnceHydrated(
      pendingAskUser.projectId,
      pendingAskUser.worktreeId,
      awaitingLiveTasks,
    );
  }
  return { tabs: nextTabs, preservedAnyOnRestore };
}

function closeRestoredChildToolsOnceHydrated(
  projectId: string,
  worktreeId: string,
  chatIds: readonly string[],
): void {
  void useLiveBackgroundTaskStore
    .getState()
    .ensureWorktreesHydrated([{ projectId, worktreeId }])
    .then((): void => {
      let store: ReturnType<typeof chatStoreApi>;
      try {
        store = chatStoreApi();
      } catch {
        return;
      }
      const liveTasks = useLiveBackgroundTaskStore.getState();
      const key = `${projectId}/${worktreeId}`;
      store.setState((state) => {
        const wc = state.worktreeChats[key];
        if (!wc) return state;
        let changed = false;
        const nextTabs = wc.tabs.map((tab): ChatTab => {
          if (!chatIds.includes(tab.id) || tab.status === 'streaming') {
            return tab;
          }
          const liveness = selectChildToolLiveness(
            liveTasks,
            projectId,
            worktreeId,
            tab.id,
          );
          if (liveness.kind !== 'no-live-session') return tab;
          if (
            hasPendingPromptForLiveTab(tab, {
              projectId,
              worktreeId,
              pendingQuestions: state.pendingQuestions,
              pendingApprovals: state.pendingApprovals,
            })
          ) {
            return tab;
          }
          const messages = settleRestoredInterruptedMessages(
            tab.messages,
            Date.now(),
            {
              liveness,
              codexRootThreadId: tab.sdkSessionId,
            },
          );
          if (messages === tab.messages) return tab;
          changed = true;
          return { ...tab, messages };
        });
        if (!changed) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: { ...wc, tabs: nextTabs },
          },
        };
      });
    });
}
