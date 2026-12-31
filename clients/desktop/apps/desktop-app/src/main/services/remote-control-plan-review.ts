import {
  isRemoteControlPlanReviewSource,
  type RemoteControlChatPlanReview,
} from '@canopy/protocol/remote-control/shell';

export interface PlanReviewProjectionTab {
  readonly planMode?: boolean;
  readonly pendingPlanExit?: Readonly<Record<string, unknown>> | null;
  readonly pendingPlanExitRequestId?: string | null;
  readonly trackedPlanId?: string | null;
  readonly trackedPlanSource?: string | null;
  readonly trackedPlanReviewStatus?: string | null;
  readonly latestRevisionNumber?: number | null;
}

export function projectRemoteControlPlanReview(
  surface: string,
  tab: PlanReviewProjectionTab,
): RemoteControlChatPlanReview | null {
  if (surface !== 'worktree' || tab.planMode !== true) return null;
  const source = tab.pendingPlanExit?.source;
  if (!isRemoteControlPlanReviewSource(source)) return null;
  if (tab.trackedPlanSource !== source) return null;
  if (tab.trackedPlanReviewStatus !== 'pending') return null;
  const requestId = tab.pendingPlanExitRequestId;
  const planId = tab.trackedPlanId;
  const revisionNumber = tab.latestRevisionNumber;
  if (!requestId || !planId) return null;
  if (revisionNumber === undefined || revisionNumber === null) return null;
  return { source, requestId, planId, revisionNumber };
}
