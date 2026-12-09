import 'server-only';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { readDiscordConfig } from './config';

/**
 * Whether Settings → Connections offers Discord to this person (CAN-9007):
 * they are signed in and this deployment has the Discord bot's config.
 * Otherwise the row is hidden. The page data, the nav, the settings
 * routes and the link flow all use this one rule.
 */
export async function discordOffered(
  user: BrowserFeatureFlagUser & { readonly isAnonymous?: boolean },
): Promise<boolean> {
  if (readDiscordConfig() === null) return false;
  return user.isAnonymous !== true;
}
