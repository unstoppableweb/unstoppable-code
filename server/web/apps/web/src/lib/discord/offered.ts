import 'server-only';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { readDiscordConfig } from './config';

export async function discordOffered(
  user: BrowserFeatureFlagUser & { readonly isAnonymous?: boolean },
): Promise<boolean> {
  if (readDiscordConfig() === null) return false;
  return user.isAnonymous !== true;
}
