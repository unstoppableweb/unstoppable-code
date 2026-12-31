import type {
  OrganizationSettingsSubtab,
  SettingsBootstrap,
  SettingsNavModel,
  SettingsOrganizationBootstrap,
} from '@canopy/protocol/settings';
import { visibleOrganizationSettingsSubtabs } from '@canopy/protocol/settings/organization-permissions';

export function settingsNavModelFromBootstrap(
  bootstrap: SettingsBootstrap,
  browsedOrganizationId: string | null,
): SettingsNavModel {
  const organization =
    browsedOrganizationId !== null &&
    bootstrap.organization !== null &&
    bootstrap.organization.id === browsedOrganizationId
      ? bootstrap.organization
      : null;
  const membership =
    organization === null
      ? undefined
      : bootstrap.organizations.find(
          (candidate) => candidate.id === organization.id,
        );
  return {
    account: {
      aiGatewayEnabled: bootstrap.account.aiGatewayEnabled,
      billingEnabled: bootstrap.account.billingEnabled,
      digestsEnabled: bootstrap.account.digestsEnabled,
      integrationsEnabled: bootstrap.account.integrationsEnabled,
      gitEnabled: bootstrap.account.gitEnabled === true,
      delegationEnabled: bootstrap.account.delegationEnabled,
      providerApiKeys: bootstrap.account.providerApiKeys,
    },
    adminVisible: false,
    organization:
      organization === null
        ? null
        : {
            id: organization.id,
            name: organization.name,
            visibleTabs: organizationVisibleTabsFromBootstrap(organization),
            disabledTabs: organization.disabledTabs,
            billingNeedsAttention: organization.billingNeedsAttention,
            viewerRole: organization.viewerRole,
            logoUrl: membership?.logoUrl ?? null,
            isPersonal: organization.isPersonal,
            settingsSubtabs:
              organizationSettingsSubtabsFromBootstrap(organization),
          },
    organizations: bootstrap.organizations.map((candidate) => ({
      id: candidate.id,
      name: candidate.name,
      logoUrl: candidate.logoUrl ?? null,
      role: candidate.role,
      isPersonal: candidate.isPersonal,
    })),
    viewer: {
      name: bootstrap.viewer.name,
      email: bootstrap.viewer.email,
      image: bootstrap.viewer.image ?? null,
    },
  };
}

export function organizationVisibleTabsFromBootstrap(
  organization: SettingsOrganizationBootstrap,
): SettingsOrganizationBootstrap['visibleTabs'] {
  const tabs = personalSettingsTabs(organization);
  if (organization.transcriptsEnabled !== true || tabs.includes('transcripts'))
    return tabs;
  const settingsIndex = tabs.indexOf('settings');
  const at = settingsIndex === -1 ? tabs.length : settingsIndex;
  return [...tabs.slice(0, at), 'transcripts', ...tabs.slice(at)];
}

function personalSettingsTabs(
  organization: SettingsOrganizationBootstrap,
): SettingsOrganizationBootstrap['visibleTabs'] {
  const tabs = organization.visibleTabs;
  if (
    !organization.isPersonal ||
    tabs.includes('settings') ||
    organizationSettingsSubtabsFromBootstrap(organization).length === 0
  )
    return tabs;
  return [...tabs, 'settings'];
}

export function organizationSettingsSubtabsFromBootstrap(
  organization: SettingsOrganizationBootstrap,
): OrganizationSettingsSubtab[] {
  return visibleOrganizationSettingsSubtabs({
    aiGatewayEnabled: organization.aiGatewayEnabled,
    viewerRole: organization.viewerRole,
    lapsed: organization.lapse !== null,
    billingEnabled: organization.billingEnabled,
    canViewUsageStats: organization.canViewUsageStats,
    externalAgentsPolicy: false,
    personal: organization.isPersonal,
  });
}
