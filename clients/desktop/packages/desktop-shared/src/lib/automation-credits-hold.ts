import { creditsHoldShown } from '@canopy/protocol/automations/credits-hold';
import type { ScheduledActivity } from '../types';

export function creditsHoldLabel(
  activity: Pick<ScheduledActivity, 'enabled' | 'schedule' | 'creditsHold'>,
): string | undefined {
  if (!creditsHoldShown(activity)) return undefined;
  return activity.creditsHold?.owner === 'organization'
    ? 'Waiting for organization credits'
    : 'Waiting for credits';
}
