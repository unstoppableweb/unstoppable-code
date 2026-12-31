import 'server-only';
import type { MessagingDesktopSetupTarget } from '@canopy/protocol/messaging-channels/desktop-setup';
import { isBotTriggersEnabledFor } from '@/lib/feature-flags/bot-triggers';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isSlackMentionsEnabledFor } from '@/lib/feature-flags/slack-mentions';
import { webhookOffered } from '@/lib/messaging-channels/webhook/offered';
import { telegramOffered } from '@/lib/telegram/settings';

type GateUser = BrowserFeatureFlagUser & { readonly isAnonymous: boolean };

const DESKTOP_SETUP_CHANNEL_GATES: Readonly<
  Partial<
    Record<MessagingDesktopSetupTarget, (user: GateUser) => Promise<boolean>>
  >
> = {
  slack: isSlackMentionsEnabledFor,
  telegram: telegramOffered,
  webhook: webhookOffered,
  'bot-triggers': isBotTriggersEnabledFor,
};

export async function desktopSetupChannelOffered(
  channel: MessagingDesktopSetupTarget,
  user: GateUser,
): Promise<boolean> {
  const gate = DESKTOP_SETUP_CHANNEL_GATES[channel];
  return gate === undefined ? false : gate(user);
}
