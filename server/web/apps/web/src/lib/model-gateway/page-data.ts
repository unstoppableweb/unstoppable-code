import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import {
  readOrganizationTeamPageData,
  toOrganizationTeamPageDto,
} from '@/lib/settings/organization-team-page-data';
import {
  personalGatewayConfig,
  personalGatewayKind,
  personalGatewayUseInCloudChats,
} from './service';
import type { z } from 'zod';
import type { aiGatewaySettingsRouteSchema } from '@canopy/protocol/model-gateway';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { requireGatewaySettings, resolvePersonalGatewayScope } from './service';
import { isAiGatewaySettingsAvailable } from './settings-availability';

export async function readAiGatewayPageData(
  user: CurrentAccountUser,
  route: z.output<typeof aiGatewaySettingsRouteSchema>,
) {
  if (route.scope === 'account') {
    await requireGatewaySettings(user.id, isAiGatewaySettingsAvailable);
    const scope = await resolvePersonalGatewayScope(user.id);
    const gateway = personalGatewayConfig(scope.externalId, scope.config);
    return {
      kind: 'account.ai-gateway' as const,
      data: {
        organizationId: scope.externalId,
        gateway,
        useInCloudChats: personalGatewayUseInCloudChats(scope.config),
        gatewayKind: personalGatewayKind(scope.config),
      },
    };
  }
  await requireGatewaySettings(user.id);
  // Personal's AI gateway subtab edits its owner's account gateway.
  const team = await readOrganizationTeamPageData(user, route.organizationId, {
    allowPersonal: true,
    mobileBrowser: false,
  });
  if (team.status !== 'ok')
    throw new TeamServiceError(
      team.status === 'forbidden' ? 403 : 404,
      'AI gateway settings are unavailable.',
    );
  if (
    team.data.detail.viewerRole !== 'OWNER' &&
    team.data.detail.viewerRole !== 'ADMIN'
  )
    throw new TeamServiceError(
      403,
      'AI gateway settings require an owner or admin.',
    );
  return {
    kind: 'organization.settings' as const,
    // The gate above passed, so the AI gateway subtab is listed.
    data: { ...toOrganizationTeamPageDto(team.data), aiGatewayEnabled: true },
  };
}
