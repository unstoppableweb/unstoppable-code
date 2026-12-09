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

/**
 * `/organization/[orgId]/settings` — organization configuration (usage settings, danger
 * zone). Members and teams are now their own first-class tabs. Thin
 * server component: loads/validates via {@link loadTeamPageData}, then renders
 * the shared settings page.
 */
export default async function TeamSettingsPage({
  params,
}: TeamSettingsPageProps): Promise<JSX.Element> {
  const { orgId } = await params;
  const [data, aiGatewayEnabled] = await Promise.all([
    loadTeamPageData(orgId, { allowPersonal: true }),
    loadAiGatewayEnabled(),
  ]);
  // Personal's only Settings page is AI gateway.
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
