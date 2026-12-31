import type { TrackedPlanData } from '@canopy/desktop-shared/types';

/**
 * Whether the plan has a share anyone else can see. `private` is only a
 * storage value (a legacy private-only cloud copy that list endpoints hide),
 * so such a plan reads as unshared and Share opens the scope picker.
 */
export function hasVisiblePlanShare(
  plan: Pick<TrackedPlanData, 'share'>,
): boolean {
  return plan.share !== undefined && plan.share.shareScope !== 'private';
}
