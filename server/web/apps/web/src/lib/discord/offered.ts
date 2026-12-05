import 'server-only';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isDiscordRequestsEnabledFor } from '@/lib/feature-flags/discord-requests';
import { readDiscordConfig } from './config';

/**
 * Whether Settings → Connections offers Discord to this person (CAN-9007):
 * the Discord flag is on for them and this deployment has the Discord bot's
 * config. Otherwise the row is hidden. The page data, the nav, the settings
 * routes and the link flow all use this one rule.
 */
export async function discordOffered(
  user: BrowserFeatureFlagUser & { readonly isAnonymous?: boolean },
): Promise<boolean> {
  if (readDiscordConfig() === null) return false;
  return isDiscordRequestsEnabledFor({
    ...user,
    isAnonymous: user.isAnonymous ?? false,
  });
}
