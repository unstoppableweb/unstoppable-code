import type { JSX } from 'react';
import { OrganizationSettingsPage } from '@canopy/ui-app/settings/organization/OrganizationSettingsPage';
import { toOrganizationTeamPageDto } from '@/lib/settings/organization-team-page-data';
import { loadTeamPageData } from '../team-page-data';
import { loadExternalAgentsEnabled } from './external-agents-enabled';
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
  const [data, externalAgentsEnabled, aiGatewayEnabled] = await Promise.all([
    loadTeamPageData(orgId),
    loadExternalAgentsEnabled(),
    loadAiGatewayEnabled(),
  ]);

  return (
    <OrganizationSettingsPage
      route={{ scope: 'organization', organizationId: orgId, page: 'settings' }}
      page={{
        kind: 'organization.settings',
        data: {
          ...toOrganizationTeamPageDto(data),
          externalAgentsEnabled,
          aiGatewayEnabled,
        },
      }}
    />
  );
}
