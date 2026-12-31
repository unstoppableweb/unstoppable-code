import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { errorLogFields } from '../slack/response';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopyDesktopSlackOrchestratorRequests;

export async function isSlackMentionsEnabledFor(
  user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
): Promise<boolean> {
  if (user.isAnonymous) return false;
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Slack mentions flag context failed', {
      error,
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

export async function isSlackMentionIngressEnabled(
  teamId: string,
): Promise<boolean> {
  try {
    return await variation(FLAG.key, {
      kind: 'user',
      key: `slack-team:${teamId}`,
      anonymous: true,
    });
  } catch (error) {
    loggerFor('feature-flags').warn('Slack mention ingress flag failed', {
      ...errorLogFields(error),
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}
