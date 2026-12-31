import 'server-only';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isSlackMentionsEnabledFor } from '@/lib/feature-flags/slack-mentions';
import { readSlackLinkConfig } from '@/lib/slack/config';

export async function slackOffered(
  user: BrowserFeatureFlagUser & { readonly isAnonymous?: boolean },
): Promise<boolean> {
  if (readSlackLinkConfig() === null) return false;
  return isSlackMentionsEnabledFor({
    ...user,
    isAnonymous: user.isAnonymous ?? false,
  });
}
