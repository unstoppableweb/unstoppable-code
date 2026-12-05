import { isCloudProviderKeysEnabled } from '@/lib/feature-flags/ai-gateway';
import { isAiGatewaySettingsAvailable } from '@/lib/model-gateway/settings-availability';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import 'server-only';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { isCloudGitConnectOffered } from '@/lib/cloud/cloud-git-enabled';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import { LEGACY_FREE_ACCESS } from '@/lib/billing/legacy-wire-constants';
import type { OrganizationSettingsNavModel, SettingsNavModel } from './types';

/**
 * Call after the owning route's existing auth guard, using its resolved user.
 * The account strip and rail should consume this same result. Flag helpers
 * retain their own configured/unavailable defaults and browser-user targeting.
 * Admin visibility is display policy; it does not authorize admin pages/APIs.
 */
export async function loadSettingsNavModel(
  user: BrowserFeatureFlagUser,
  organization: OrganizationSettingsNavModel | null = null,
): Promise<SettingsNavModel> {
  const [
    billingEnabled,
    digestsEnabled,
    externalAgentsEnabled,
    labsEnabled,
    aiGatewayEnabled,
    providerApiKeys,
    delegationEnabled,
    slackEnabled,
    discordEnabled,
    telegramEnabled,
    webhookEnabled,
  ] = await Promise.all([
    isCanopyBillingEnabledForBrowserUser(user),

    isDigestsEnabled('digest-list'),
    import('@/lib/external-agents/access')
      .then((module) => module.externalAgentsEnabledForBrowserUser(user))
      .catch(() => false),
    import('@/lib/experiments/account-labs')
      .then((module) => module.listsAccountLabs(user))
      .catch(() => false),
    isAiGatewaySettingsAvailable(user),
    isCloudProviderKeysEnabled(user),
    isCloudManagedDelegationEnabledFor(user),
    import('@/lib/slack/link/offered')
      .then((module) => module.slackOffered(user))
      .catch(() => false),
    import('@/lib/discord/offered')
      .then((module) => module.discordOffered(user))
      .catch(() => false),
    import('@/lib/telegram/settings')
      .then((module) => module.telegramOffered(user))
      .catch(() => false),
    import('@/lib/messaging-channels/webhook/offered')
      .then((module) => module.webhookOffered(user))
      .catch(() => false),
  ]);

  return {
    account: {
      aiGatewayEnabled,
      // The `providerApiKeys` capability, from the same server-only flag the
      // web client reports it from. Desktop's bootstrap omits it, so the item
      // stays hidden there.
      providerApiKeys,
      billingEnabled,
      digestsEnabled,
      // GitHub for cloud work, Slack (CAN-7606), Telegram (CAN-9005), the
      // webhook (CAN-9006) or Discord (CAN-9007); the page shows each one only
      // where it is offered.
      integrationsEnabled:
        isCloudGitConnectOffered() ||
        slackEnabled ||
        telegramEnabled ||
        webhookEnabled ||
        discordEnabled,
      externalAgentsEnabled,
      // compat: names the Billing item "AI Credits" on shipped hosts.
      freeAccess: LEGACY_FREE_ACCESS,
      labsEnabled,
      delegationEnabled,
      // Every web account sets chat detail here; desktop has it in Display.
      appearanceEnabled: true,
    },
    adminVisible: user.role === 'ADMIN',
    organization,
  };
}
