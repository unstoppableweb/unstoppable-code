import { isCloudProviderKeysEnabled } from '@/lib/feature-flags/ai-gateway';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import 'server-only';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { isCloudGitConnectOffered } from '@/lib/cloud/cloud-git-enabled';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import { LEGACY_FREE_ACCESS } from '@/lib/billing/legacy-wire-constants';
import type { OrganizationSettingsNavModel, SettingsNavModel } from './types';

export async function loadSettingsNavModel(
  user: BrowserFeatureFlagUser,
  organization: OrganizationSettingsNavModel | null = null,
): Promise<SettingsNavModel> {
  const [
    billingEnabled,
    digestsEnabled,
    labsEnabled,
    providerApiKeys,
    delegationEnabled,
    slackEnabled,
    discordEnabled,
    telegramEnabled,
    webhookEnabled,
  ] = await Promise.all([
    isCanopyBillingEnabledForBrowserUser(user),

    isDigestsEnabled('digest-list'),
    import('@/lib/experiments/account-labs')
      .then((module) => module.listsAccountLabs(user))
      .catch(() => false),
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
      aiGatewayEnabled: true,
      providerApiKeys,
      billingEnabled,
      digestsEnabled,
      integrationsEnabled:
        isCloudGitConnectOffered() ||
        slackEnabled ||
        telegramEnabled ||
        webhookEnabled ||
        discordEnabled,
      gitEnabled: isCloudGitConnectOffered(),
      externalAgentsEnabled: true,
      freeAccess: LEGACY_FREE_ACCESS,
      labsEnabled,
      delegationEnabled,
      appearanceEnabled: true,
    },
    adminVisible: user.role === 'ADMIN',
    organization,
  };
}
