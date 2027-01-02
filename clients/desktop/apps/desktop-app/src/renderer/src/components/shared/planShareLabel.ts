import type { TrackedPlanData } from '@canopy/desktop-shared/types';

export function hasVisiblePlanShare(
  plan: Pick<TrackedPlanData, 'share'>,
): boolean {
  return plan.share !== undefined && plan.share.shareScope !== 'private';
}
