import type { JSX } from 'react';
import { notFound } from 'next/navigation';
import { canAccessAiGatewaySettings } from '@canopy/protocol/settings/organization-permissions';
import { OrganizationSettingsPage } from '@canopy/ui-app/settings/organization/OrganizationSettingsPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';
import { loadAiGatewayEnabled } from './ai-gateway-enabled';

interface TeamSettingsPageProps {
  params: Promise<{ orgId: string }>;
}

export default async function TeamSettingsPage({
  params,
}: TeamSettingsPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const [data, aiGatewayEnabled] = await Promise.all([
    loadTeamPageData(orgId, { allowPersonal: true }),
    loadAiGatewayEnabled(),
  ]);
  if (
    data.isPersonal === true &&
    !canAccessAiGatewaySettings({
      aiGatewayEnabled,
      viewerRole: data.detail.viewerRole,
    })
  )
    notFound();

  return (
    <OrganizationSettingsPage
      route={{ scope: 'organization', organizationId: orgId, page: 'settings' }}
      page={{
        kind: 'organization.settings',
        data: {
          ...toOrganizationTeamPageDto(data),
          externalAgentsEnabled: true,
          aiGatewayEnabled,
        },
      }}
    />
  );
}
