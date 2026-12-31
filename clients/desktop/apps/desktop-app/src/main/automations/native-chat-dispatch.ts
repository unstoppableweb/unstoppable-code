import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { convertsToOwnedChatPipeline } from './chat-automation-conversion';
import { isReviewHeld } from './review-hold';

export function refusesNativeChatDispatch(
  activity: ScheduledActivity,
): boolean {
  return isReviewHeld(activity) || convertsToOwnedChatPipeline(activity);
}
