import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';
import { isOrdinaryLocalDevelopmentWithoutLaunchDarkly } from './local-development';

const HOME_COMPOSER_FLAG = SERVER_ONLY_FEATURE_FLAGS.homeComposerEnabled;

const ANONYMOUS_HOME_COMPOSER_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-home-composer',
  anonymous: true,
};

export async function isSignedOutComposerEnabledForAnonymous(): Promise<boolean> {
  if (isOrdinaryLocalDevelopmentWithoutLaunchDarkly()) {
    return true;
  }

  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    process.env.CANOPY_PORTAL_E2E_SIGNED_OUT_COMPOSER === '1'
  ) {
    return true;
  }
  return serverOnlyVariation(
    HOME_COMPOSER_FLAG.key,
    ANONYMOUS_HOME_COMPOSER_CONTEXT,
  );
}
