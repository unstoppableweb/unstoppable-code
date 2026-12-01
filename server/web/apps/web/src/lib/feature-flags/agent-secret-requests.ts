import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopySharedAgentSecretRequests;

/**
 * Agent secret requests for a signed-in person in cloud chats
 * (`canopy-shared-agent-secret-requests`): whether a send of theirs may
 * announce the `secret_requests` capability to Agentic Core, and whether the
 * web core takes their secret submissions, lists and revokes. Guests never
 * get it: they cannot provide secrets. A context that cannot be built falls
 * back as the flag's own unavailable value does.
 */
export async function isAgentSecretRequestsEnabledFor(
  user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
): Promise<boolean> {
  if (user.isAnonymous) return false;
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn(
      'Agent secret requests flag context failed',
      { error },
    );
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}
