import 'server-only';
import type { MessagingDesktopSetupTarget } from '@canopy/protocol/messaging-channels/desktop-setup';
import { isBotTriggersEnabledFor } from '@/lib/feature-flags/bot-triggers';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isSlackMentionsEnabledFor } from '@/lib/feature-flags/slack-mentions';
import { webhookOffered } from '@/lib/messaging-channels/webhook/offered';
import { telegramOffered } from '@/lib/telegram/settings';

type GateUser = BrowserFeatureFlagUser & { readonly isAnonymous: boolean };

/**
 * Which channels a desktop may set itself up for (the messaging desktop
 * setup), and each one's offered rule: the same rule its settings row and
 * its own routes use. A new channel that names a computer set up for agents
 * adds one line here. A channel without one (Discord, until its connect
 * names a computer) is refused as `not_enabled`. Bot triggers (CAN-10271)
 * is a target, not a channel: Linear and a Bot's webhook need this computer
 * paired for agents, behind their one release flag.
 */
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
