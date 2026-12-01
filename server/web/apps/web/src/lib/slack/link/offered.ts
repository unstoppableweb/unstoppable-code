import 'server-only';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isSlackMentionsEnabledFor } from '@/lib/feature-flags/slack-mentions';
import { readSlackLinkConfig } from '@/lib/slack/config';

/**
 * Whether Account → Integrations offers the Slack section to this person
 * (CAN-7606): the Slack gate is on for them and this deployment has the Slack
 * app config. Production has the config since CAN-7637, but the Slack gate
 * stays off there, so it shows no Slack section and adds no Integrations nav
 * entry until the gate opens. The page data, the nav and the link read all
 * use this one rule.
 */
export async function slackOffered(
  user: BrowserFeatureFlagUser & { readonly isAnonymous?: boolean },
): Promise<boolean> {
  if (readSlackLinkConfig() === null) return false;
  return isSlackMentionsEnabledFor({
    ...user,
    isAnonymous: user.isAnonymous ?? false,
  });
}
