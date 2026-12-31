import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import {
  readOrganizationTeamPageData,
  toOrganizationTeamPageDto,
} from '@/lib/settings/organization-team-page-data';
import { personalAiGatewayRead } from './service';
import type { z } from 'zod';
import type { aiGatewaySettingsRouteSchema } from '@canopy/protocol/model-gateway';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { requireGatewaySettings, resolvePersonalGatewayScope } from './service';

export async function readAiGatewayPageData(
  user: CurrentAccountUser,
  route: z.output<typeof aiGatewaySettingsRouteSchema>,
) {
  if (route.scope === 'account') {
    await requireGatewaySettings(user.id);
    const scope = await resolvePersonalGatewayScope(user.id);
    return {
      kind: 'account.ai-gateway' as const,
      data: {
        organizationId: scope.externalId,
        ...personalAiGatewayRead(scope.externalId, scope.config),
      },
    };
  }
  await requireGatewaySettings(user.id);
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
    data: { ...toOrganizationTeamPageDto(team.data), aiGatewayEnabled: true },
  };
}
