import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

/**
 * Read before any user exists, like `isBrowserGuestsEnabledForAnonymous`, so
 * targeting is all-or-nothing per environment: a mint kill switch.
 */
const ANONYMOUS_MOBILE_GUESTS_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-mobile-guests',
  anonymous: true,
};

export async function isMobileGuestsEnabledForAnonymous(): Promise<boolean> {
  return serverOnlyVariation(
    SERVER_ONLY_FEATURE_FLAGS.mobileGuestsEnabled.key,
    ANONYMOUS_MOBILE_GUESTS_CONTEXT,
  );
}
