// ---------------------------------------------------------------------------
// Compatibility shim for Electron main's Slack interest profile sync
// (CAN-9803, CAN-9910).
//
// core-daemon owns the one Slack interest profile sync, its four sources,
// the block list, and the web-core `core.slack.interestProfile.put` push
// (`core.slack.interestTerms.*`). Electron main runs no second profile sync
// or web-core pusher; `startSlackInterestProfileSync` stays as a no-op
// entrypoint so `main/index.ts` stays untouched.
// ---------------------------------------------------------------------------

import { readCurrentSlackInterestTermsOnDaemon } from './terms-route';

/** Whether this computer listens for Slack, read from core-daemon. */
export async function slackListeningOn(): Promise<boolean> {
  return (await readCurrentSlackInterestTermsOnDaemon()).listening;
}

/**
 * Core-daemon owns and runs the one Slack interest profile sync lifecycle;
 * Electron main starts no second sync or web-core pusher.
 */
export function startSlackInterestProfileSync(): () => void {
  return () => undefined;
}
