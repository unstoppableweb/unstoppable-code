import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation } from './server';

const FLAG = CLIENT_FEATURE_FLAGS.canopyDesktopDiscordOrchestratorRequests;

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/**
 * Discord requests for a signed-in person
 * (`canopy-desktop-discord-orchestrator-requests`, CAN-9007): whether they
 * may link a Discord user to their account and computer, and whether a
 * message of theirs resolves to that computer. The same flag gates the
 * desktop's Discord sessions (CAN-9004). Anonymous users never get it. A
 * context that cannot be built answers the flag's unavailable value.
 */
export async function isDiscordRequestsEnabledFor(
  user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
): Promise<boolean> {
  if (user.isAnonymous) return false;
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Discord requests flag context failed', {
      error: errorName(error),
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

/**
 * Whether Discord's interactions endpoint and gateway worker record
 * messages from this realm (a server, or `dm`). The account isn't known at
 * ingress, so the realm is the context (`discord-guild:<id>` or
 * `discord-dm`), which a LaunchDarkly rule can target without changing the
 * desktop fallthrough. A thrown error answers the unavailable value (off).
 */
export async function isDiscordIngressEnabled(realm: string): Promise<boolean> {
  try {
    return await variation(FLAG.key, {
      kind: 'user',
      key: realm === 'dm' ? 'discord-dm' : `discord-guild:${realm}`,
      anonymous: true,
    });
  } catch (error) {
    loggerFor('feature-flags').warn('Discord ingress flag failed', {
      error: errorName(error),
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}
