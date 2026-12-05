import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests;

/**
 * The personal webhook for one account
 * (`canopy-desktop-webhook-orchestrator-requests`, CAN-9006): whether
 * Settings → Connections shows the Webhook row and its token management,
 * and whether the send endpoint takes a token's messages. The same flag
 * makes the desktop refuse a webhook session's send (CAN-9004). Anonymous
 * users never get it. A context that cannot be built falls back to the
 * flag's unavailable value (`false`).
 */
export async function isWebhookOrchestratorRequestsEnabledFor(
  user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
): Promise<boolean> {
  if (user.isAnonymous) return false;
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Webhook flag context failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}
