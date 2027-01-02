import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { convertsToOwnedChatPipeline } from './chat-automation-conversion';
import { isReviewHeld } from '@canopy/core-runtime/node/bots/share/review-hold';

export function refusesNativeChatDispatch(
  activity: ScheduledActivity,
): boolean {
  return isReviewHeld(activity) || convertsToOwnedChatPipeline(activity);
}
