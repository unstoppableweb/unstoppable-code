import type { JSX, ReactNode } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { SettingsRail } from '@/components/settings-nav/SettingsRail';
import { WebBillingSettingsSlotsProvider } from '@/components/billing/web-billing-settings-slots';
import { WebOrganizationSettingsSlots } from '@/components/team/web-organization-settings-slots';
import { WebOrganizationSettingsSubtabSlots } from '@/components/team/settings/web-organization-settings-subtab-slots';
import { WebSharedArtifactsHostProvider } from '@/components/settings-host/WebSharedArtifactsHostProvider';
import {
  loadOrganizationSettingsNavModel,
  loadSettingsNavViewer,
} from '@/lib/settings-nav/load-organization-settings-nav-model';
import { loadSettingsNavModel } from '@/lib/settings-nav/load-settings-nav-model';
import { loadSettingsNavScopes } from '@/lib/settings-nav/load-settings-nav-scopes';
import type { OrganizationSettingsNavModel } from '@/lib/settings-nav/types';
import { loadSharedArtifactsEnabled } from './shared-artifacts-enabled';

interface OrganizationLayoutProps {
  readonly children: ReactNode;
  readonly params: Promise<{ orgId: string }>;
}

function OrganizationWebSlots({
  sharedArtifacts,
  children,
}: {
  readonly sharedArtifacts: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const slots = (
    <WebOrganizationSettingsSlots>
      <WebOrganizationSettingsSubtabSlots>
        <WebBillingSettingsSlotsProvider>
          {children}
        </WebBillingSettingsSlotsProvider>
      </WebOrganizationSettingsSubtabSlots>
    </WebOrganizationSettingsSlots>
  );
  return sharedArtifacts ? (
    <WebSharedArtifactsHostProvider>{slots}</WebSharedArtifactsHostProvider>
  ) : (
    slots
  );
}

export default async function OrganizationLayout({
  children,
  params,
}: OrganizationLayoutProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const user = await loadSettingsNavViewer();
  if (!user)
    return (
      <OrganizationWebSlots sharedArtifacts={false}>
        {children}
      </OrganizationWebSlots>
    );

  const [common, scopes, sharedArtifacts] = await Promise.all([
    loadSettingsNavModel(user),
    loadSettingsNavScopes(),
    loadSharedArtifactsEnabled(),
  ]);
  const organization = await loadOrganizationNavOrNull(
    orgId,
    common.account.externalAgentsEnabled === true,
  );

  return (
    <OrganizationWebSlots sharedArtifacts={sharedArtifacts}>
      <SettingsRail
        model={{ ...common, ...scopes, organization }}
        scopePath={`/organization/${orgId}`}
      />
      {children}
    </OrganizationWebSlots>
  );
}

async function loadOrganizationNavOrNull(
  orgId: string,
  externalAgentsEnabled: boolean,
): Promise<OrganizationSettingsNavModel | null> {
  try {
    return await loadOrganizationSettingsNavModel(orgId, {
      externalAgentsEnabled,
    });
  } catch (error) {
    unstable_rethrow(error);
    return null;
  }
}
