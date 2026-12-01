import { evaluateBrowserUserServerFlag } from './browser-user-server-flag';
import {
  buildApiUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { serverOnlyFlagFailureValue, serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const INVITE_LINKS_FLAG = SERVER_ONLY_FEATURE_FLAGS.inviteLinksEnabled;

export async function isInviteLinksEnabledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  try {
    return await serverOnlyVariation(
      INVITE_LINKS_FLAG.key,
      buildApiUserFeatureFlagContext(user),
    );
  } catch {
    return serverOnlyFlagFailureValue(INVITE_LINKS_FLAG);
  }
}

export async function isInviteLinksEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluateBrowserUserServerFlag(INVITE_LINKS_FLAG, user, 'invite-links');
}

/**
 * Flag evaluation for the public invite lander, where no session exists yet.
 * Uses a stable anonymous LaunchDarkly context so the kill switch still
 * applies before sign-in.
 */
export async function isInviteLinksEnabledForAnonymous(): Promise<boolean> {
  return serverOnlyVariation(INVITE_LINKS_FLAG.key, {
    kind: 'user',
    key: 'anonymous-invite-lander',
    anonymous: true,
  });
}
