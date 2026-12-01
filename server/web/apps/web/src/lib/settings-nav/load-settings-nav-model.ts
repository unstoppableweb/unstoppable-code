import { isCloudProviderKeysEnabled } from '@/lib/feature-flags/ai-gateway';
import { isAiGatewaySettingsAvailable } from '@/lib/model-gateway/settings-availability';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import 'server-only';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { isCloudGitConnectOffered } from '@/lib/cloud/cloud-git-enabled';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import { LEGACY_FREE_ACCESS } from '@/lib/billing/legacy-wire-constants';
import { isRemoteControlAvailable } from '@/lib/feature-flags/remote-control-availability';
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
    customizeEnabled,
    providerApiKeys,
    delegationEnabled,
    slackEnabled,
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
    isRemoteControlAvailable(),
    isCloudProviderKeysEnabled(user),
    isCloudManagedDelegationEnabledFor(user),
    import('@/lib/slack/link/offered')
      .then((module) => module.slackOffered(user))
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
      // GitHub for cloud work or Slack (CAN-7606); the page shows each one
      // only where it is offered.
      integrationsEnabled: isCloudGitConnectOffered() || slackEnabled,
      externalAgentsEnabled,
      // compat: names the Billing item "AI Credits" on shipped hosts.
      freeAccess: LEGACY_FREE_ACCESS,
      labsEnabled,
      pluginsEnabled: customizeEnabled,
      mcpEnabled: customizeEnabled,
      delegationEnabled,
      // Every web account sets chat detail here; desktop has it in Display.
      appearanceEnabled: true,
    },
    adminVisible: user.role === 'ADMIN',
    organization,
  };
}
