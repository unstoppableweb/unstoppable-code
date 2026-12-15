/**
 * When queued turn ratings (CAN-1521) upload. The ratings themselves are
 * `core.feedback.*` (CAN-4171 B3a), served by `core-feedback-adapter`.
 */

import {
  subscribeCanopyCloudAccountChanges,
  subscribeCanopyCloudAccountConfirmations,
} from '../lib/canopy-cloud-account-store';
import { flushCoreFeedbackOutbox } from '../canopy-runtime/core-feedback-adapter';

/** Uploads the queued ratings the signed-in account may send. */
export function flushTurnFeedbackOutbox(): Promise<void> {
  return flushCoreFeedbackOutbox();
}

/**
 * Flush queued ratings whenever the signed-in Canopy Cloud account changes or
 * a refresh confirms it.
 * This is the sign-in hook that makes "rate while signed out, then sign in"
 * work. Returns an unsubscribe closure.
 */
export function subscribeTurnFeedbackFlush(): () => void {
  const unsubscribeChanges = subscribeCanopyCloudAccountChanges(
    (account): void => {
      if (account === null) {
        return;
      }
      void flushTurnFeedbackOutbox();
    },
  );
  // A refresh that confirms the unchanged account means the server is
  // reachable again, so ratings queued while offline get another try.
  const unsubscribeConfirmations = subscribeCanopyCloudAccountConfirmations(
    (): void => {
      void flushTurnFeedbackOutbox();
    },
  );
  return (): void => {
    unsubscribeChanges();
    unsubscribeConfirmations();
  };
}
