import type {
  ApprovalRequestEvent,
  WorktreeChatBadgesSummary,
} from '@canopy/desktop-shared/types';
import { isCloseBlockingTaskType } from '@canopy/desktop-shared/lib/background-work';
import type { PendingPlanExit, PendingQuestion } from '@/stores/chat/types';

export interface ChatBadgeKeyTab {
  id: string;
  status: string;
  pendingPlanExit?: Record<string, unknown>;
}

export interface ChatBadgeKeySource {
  pendingPlanExits: Record<string, PendingPlanExit>;
  pendingQuestions: Record<string, PendingQuestion>;
  pendingApprovals: Record<string, ApprovalRequestEvent>;
  worktreeChats: Record<string, { tabs: readonly ChatBadgeKeyTab[] }>;
  persistedWorktreeBadges: Record<string, WorktreeChatBadgesSummary>;
}

export type LiveDelegateChats = Readonly<
  Record<
    string,
    {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly live: number;
      readonly queued: number;
    }
  >
>;

export type LiveProviderTaskChats = Readonly<
  Record<
    string,
    {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly liveTasks: ReadonlyArray<{ readonly taskType?: string }>;
    }
  >
>;

export interface ChatBadgeKeys {
  streaming: string;
  active: string;
  awaiting: string;
  question: string;
  toolApproval: string;
  background: string;
}

export function parseBackgroundTaskCounts(
  background: string,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  if (background === '') return counts;
  for (const pair of background.split(',')) {
    const separator = pair.lastIndexOf('=');
    counts.set(pair.slice(0, separator), Number(pair.slice(separator + 1)));
  }
  return counts;
}

export function deriveChatBadgeKeys(
  state: ChatBadgeKeySource,
  liveDelegateChats: LiveDelegateChats = {},
  liveProviderTaskChats: LiveProviderTaskChats = {},
): ChatBadgeKeys {
  const planExits = Object.values(state.pendingPlanExits);
  const planExitChatIds = new Set(planExits.map((exit) => exit.chatId));
  const unansweredQuestions = Object.values(state.pendingQuestions).filter(
    (question) => question.answeredAt === undefined,
  );
  const questionChatIds = new Set(
    unansweredQuestions.map((question) => question.chatId),
  );
  const approvals = Object.values(state.pendingApprovals);
  const approvalChatIds = new Set(approvals.map((approval) => approval.chatId));

  const streaming: string[] = [];
  const activeSessions: string[] = [];
  const awaiting: string[] = [];
  const question: string[] = [];
  const toolApproval: string[] = [];
  const backgroundCounts = new Map<string, number>();
  const addBackground = (key: string, count: number): void => {
    backgroundCounts.set(key, (backgroundCounts.get(key) ?? 0) + count);
  };

  for (const exit of planExits) {
    awaiting.push(`${exit.projectId}/${exit.worktreeId}`);
  }
  for (const pending of unansweredQuestions) {
    question.push(`${pending.projectId}/${pending.worktreeId}`);
  }
  for (const approval of approvals) {
    toolApproval.push(`${approval.projectId}/${approval.worktreeId}`);
  }

  for (const [key, chats] of Object.entries(state.worktreeChats)) {
    const hasStreaming = chats.tabs.some(
      (tab) =>
        tab.status === 'streaming' &&
        !tab.pendingPlanExit &&
        !planExitChatIds.has(tab.id) &&
        !questionChatIds.has(tab.id) &&
        !approvalChatIds.has(tab.id),
    );
    if (hasStreaming) {
      streaming.push(key);
      activeSessions.push(key);
    }
    if (chats.tabs.some((tab) => !!tab.pendingPlanExit)) {
      awaiting.push(key);
    }
  }

  for (const entry of Object.values(liveDelegateChats)) {
    if (entry.live + entry.queued <= 0) continue;
    const key = `${entry.projectId}/${entry.worktreeId}`;
    activeSessions.push(key);
    addBackground(key, entry.live + entry.queued);
  }

  for (const entry of Object.values(liveProviderTaskChats)) {
    if (entry.liveTasks.length === 0) continue;
    const key = `${entry.projectId}/${entry.worktreeId}`;
    addBackground(key, entry.liveTasks.length);
    if (
      entry.liveTasks.some((task) => isCloseBlockingTaskType(task.taskType))
    ) {
      activeSessions.push(key);
    }
  }

  for (const [key, badges] of Object.entries(state.persistedWorktreeBadges)) {
    if (badges.approvalChats.length > 0) {
      awaiting.push(key);
    }
  }

  return {
    streaming: Array.from(new Set(streaming)).sort().join(','),
    active: Array.from(new Set(activeSessions)).sort().join(','),
    awaiting: Array.from(new Set(awaiting)).sort().join(','),
    question: Array.from(new Set(question)).sort().join(','),
    toolApproval: Array.from(new Set(toolApproval)).sort().join(','),
    background: Array.from(backgroundCounts)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, count]) => `${key}=${count}`)
      .join(','),
  };
}
