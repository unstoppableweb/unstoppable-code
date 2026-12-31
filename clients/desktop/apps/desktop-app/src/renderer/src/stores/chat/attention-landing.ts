import type { ApprovalRequestEvent } from '@canopy/desktop-shared/types';
import { hasPendingApprovalForChat } from './pending-approvals';
import { hasPendingQuestionForChat } from './pending-questions';
import type { ChatTab, PendingPlanExit, PendingQuestion } from './types';

export interface AttentionLandingInput {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly tabs: readonly ChatTab[];
  readonly activeTabId: string | undefined;
  readonly hiddenChatTabIds: ReadonlySet<string>;
  readonly pendingQuestions: Record<string, PendingQuestion>;
  readonly pendingApprovals: Record<string, ApprovalRequestEvent>;
  readonly pendingPlanExits: Record<string, PendingPlanExit>;
}

export interface AttentionLanding {
  readonly tabId: string | null;
  readonly attended: boolean;
}

export const NO_ATTENTION_LANDING: AttentionLanding = {
  tabId: null,
  attended: false,
};

export function resolveAttentionLanding(
  input: AttentionLandingInput,
): AttentionLanding {
  const eligible = input.tabs.filter(
    (tab) => tab.kind !== 'file' && !input.hiddenChatTabIds.has(tab.id),
  );
  const tiers: readonly ((tab: ChatTab) => boolean)[] = [
    (tab): boolean =>
      hasPendingQuestionForChat(
        input.pendingQuestions,
        input.projectId,
        input.worktreeId,
        tab.id,
      ),
    (tab): boolean =>
      hasPendingApprovalForChat(
        input.pendingApprovals,
        input.projectId,
        input.worktreeId,
        tab.id,
      ),
    (tab): boolean => hasPendingPlanReview(input, tab),
  ];
  for (const inTier of tiers) {
    const candidates = eligible.filter(inTier);
    if (candidates.length === 0) continue;
    return {
      tabId: pickInStripOrder(candidates, input.activeTabId),
      attended: true,
    };
  }

  const unread = eligible.filter((tab) => tab.unread === true);
  if (unread.length === 0) return NO_ATTENTION_LANDING;
  if (unread.some((tab) => tab.id === input.activeTabId)) {
    return { tabId: null, attended: true };
  }
  return {
    tabId: keepOrReplace(newestUnread(unread), input.activeTabId),
    attended: true,
  };
}

function hasPendingPlanReview(
  input: AttentionLandingInput,
  tab: ChatTab,
): boolean {
  if (tab.pendingPlanExit !== undefined) return true;
  return Object.values(input.pendingPlanExits).some(
    (pending) =>
      pending.projectId === input.projectId &&
      pending.worktreeId === input.worktreeId &&
      pending.chatId === tab.id,
  );
}

function pickInStripOrder(
  candidates: readonly ChatTab[],
  activeTabId: string | undefined,
): string | null {
  if (candidates.some((tab) => tab.id === activeTabId)) return null;
  return keepOrReplace(candidates[0], activeTabId);
}

function keepOrReplace(
  tab: ChatTab | undefined,
  activeTabId: string | undefined,
): string | null {
  return tab === undefined || tab.id === activeTabId ? null : tab.id;
}

function newestUnread(tabs: readonly ChatTab[]): ChatTab | undefined {
  let newest: ChatTab | undefined;
  let newestTime = Number.NEGATIVE_INFINITY;
  for (const tab of tabs) {
    const time = tabActivityTime(tab);
    if (newest === undefined || time >= newestTime) {
      newest = tab;
      newestTime = time;
    }
  }
  return newest;
}

function tabActivityTime(tab: ChatTab): number {
  let latestMessage = Number.NEGATIVE_INFINITY;
  for (const message of tab.messages) {
    if (validTime(message.timestamp)) {
      latestMessage = Math.max(latestMessage, message.timestamp);
    }
  }
  if (latestMessage !== Number.NEGATIVE_INFINITY) return latestMessage;
  if (validTime(tab.lastEventAt)) return tab.lastEventAt;
  const created = Date.parse(tab.createdAt);
  return validTime(created) ? created : Number.NEGATIVE_INFINITY;
}

function validTime(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}
