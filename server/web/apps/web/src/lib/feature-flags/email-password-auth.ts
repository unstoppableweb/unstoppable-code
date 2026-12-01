import type { LDContext } from '@launchdarkly/node-server-sdk';
import { evaluateBrowserUserServerFlag } from './browser-user-server-flag';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';
import type { BrowserFeatureFlagUser } from './context';

const EMAIL_PASSWORD_AUTH_FLAG =
  SERVER_ONLY_FEATURE_FLAGS.emailPasswordAuthEnabled;

const ANONYMOUS_EMAIL_PASSWORD_AUTH_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-email-password-auth',
};

export async function isEmailPasswordAuthEnabledForAnonymous(): Promise<boolean> {
  return serverOnlyVariation(
    EMAIL_PASSWORD_AUTH_FLAG.key,
    ANONYMOUS_EMAIL_PASSWORD_AUTH_CONTEXT,
  );
}

export async function isEmailPasswordAuthEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluateBrowserUserServerFlag(
    EMAIL_PASSWORD_AUTH_FLAG,
    user,
    'email/password auth',
  );
}
