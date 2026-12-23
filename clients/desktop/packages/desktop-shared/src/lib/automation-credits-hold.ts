// CAN-5727: the label a schedule held for AI Credits shows, from the shared
// protocol rule for listed schedules.

import { creditsHoldShown } from '@canopy/protocol/automations/credits-hold';
import type { ScheduledActivity } from '../types';

/**
 * The status a held schedule shows in place of its next run time. Undefined
 * when the hold doesn't count, so the normal status shows.
 */
export function creditsHoldLabel(
  activity: Pick<ScheduledActivity, 'enabled' | 'schedule' | 'creditsHold'>,
): string | undefined {
  if (!creditsHoldShown(activity)) return undefined;
  return activity.creditsHold?.owner === 'organization'
    ? 'Waiting for organization credits'
    : 'Waiting for credits';
}
