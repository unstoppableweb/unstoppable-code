import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.ssoRedirectEnabled;

const ANONYMOUS_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-sso-redirect',
  anonymous: true,
};

export async function isSsoRedirectEnabledForAnonymous(): Promise<boolean> {
  return serverOnlyVariation(FLAG.key, ANONYMOUS_CONTEXT);
}
