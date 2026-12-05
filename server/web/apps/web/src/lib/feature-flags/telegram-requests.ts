import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopyDesktopTelegramOrchestratorRequests;

/**
 * Telegram requests for a signed-in person
 * (`canopy-desktop-telegram-orchestrator-requests`, CAN-9005): whether
 * Settings → Connections shows them the Telegram row, whether they may link
 * a Telegram account, and whether a message of theirs resolves to their
 * computer. The same flag gates the desktop's Telegram session (CAN-9004).
 * Anonymous users never get it. A context that cannot be built answers the
 * flag's unavailable value, which is off.
 */
export async function isTelegramRequestsEnabledFor(
  user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
): Promise<boolean> {
  if (user.isAnonymous) return false;
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Telegram requests flag context failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

/**
 * Whether the Telegram webhook records messages sent to this bot. The
 * sender's account isn't known at ingress, so the bot is the context:
 * `telegram-bot:<botId>`, which a LaunchDarkly rule can target without
 * changing the desktop fallthrough (as Slack's `slack-team:` keys do). Off
 * for the bot means nothing is recorded and no setup notice is sent; the
 * account's own flag is checked again at dispatch. A thrown error answers
 * the flag's unavailable value (off).
 */
export async function isTelegramIngressEnabled(
  botId: string,
): Promise<boolean> {
  try {
    return await variation(FLAG.key, {
      kind: 'user',
      key: `telegram-bot:${botId}`,
      anonymous: true,
    });
  } catch (error) {
    loggerFor('feature-flags').warn('Telegram ingress flag failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}
