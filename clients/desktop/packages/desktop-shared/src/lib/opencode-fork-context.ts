import type { PersistedChatTab } from '../types';

type ForkPlanTab = Pick<
  PersistedChatTab,
  | 'pendingPlanExit'
  | 'pendingPlanExitRequestId'
  | 'trackedPlanId'
  | 'trackedPlanSource'
  | 'trackedPlanReviewStatus'
  | 'latestRevisionNumber'
  | 'hasOutstandingProposal'
>;

function clearOpenCodeForkPlanReview(tab: ForkPlanTab): void {
  delete tab.pendingPlanExit;
  delete tab.pendingPlanExitRequestId;
  delete tab.trackedPlanId;
  delete tab.trackedPlanSource;
  delete tab.trackedPlanReviewStatus;
  delete tab.latestRevisionNumber;
  delete tab.hasOutstandingProposal;
}

export function prepareOpenCodeVisibleFork(
  tab: ForkPlanTab & Pick<PersistedChatTab, 'forkedFrom'>,
): void {
  if (tab.forkedFrom) {
    if (tab.forkedFrom.atMessageId)
      tab.forkedFrom.modelContext = 'visible-transcript';
    else delete tab.forkedFrom.modelContext;
  }
  clearOpenCodeForkPlanReview(tab);
}
