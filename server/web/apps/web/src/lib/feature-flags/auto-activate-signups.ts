import type { LDContext } from '@launchdarkly/node-server-sdk';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.autoActivateSignupsEnabled;

const ANONYMOUS_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-auto-activate-signups',
  anonymous: true,
};

export async function isAutoActivateSignupsEnabled(): Promise<boolean> {
  if (isSignUpClosed()) return false;
  return serverOnlyVariation(FLAG.key, ANONYMOUS_CONTEXT);
}
