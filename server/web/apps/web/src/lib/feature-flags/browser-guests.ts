import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';
import { isOrdinaryLocalDevelopmentWithoutLaunchDarkly } from './local-development';

const BROWSER_GUESTS_FLAG = SERVER_ONLY_FEATURE_FLAGS.browserGuestsEnabled;

const ANONYMOUS_BROWSER_GUESTS_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-browser-guests',
  anonymous: true,
};

export async function isBrowserGuestsEnabledForAnonymous(): Promise<boolean> {
  if (isOrdinaryLocalDevelopmentWithoutLaunchDarkly()) {
    return true;
  }

  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    process.env.CANOPY_PORTAL_E2E_BROWSER_GUESTS === '1'
  ) {
    return true;
  }
  return serverOnlyVariation(
    BROWSER_GUESTS_FLAG.key,
    ANONYMOUS_BROWSER_GUESTS_CONTEXT,
  );
}
