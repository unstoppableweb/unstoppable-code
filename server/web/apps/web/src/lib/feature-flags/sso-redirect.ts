import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.ssoRedirectEnabled;

/**
 * Automatic SSO entry runs before a user exists, so rollout is intentionally
 * all-or-nothing per environment rather than targeted to a browser user.
 */
const ANONYMOUS_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-sso-redirect',
  anonymous: true,
};

export async function isSsoRedirectEnabledForAnonymous(): Promise<boolean> {
  return serverOnlyVariation(FLAG.key, ANONYMOUS_CONTEXT);
}
