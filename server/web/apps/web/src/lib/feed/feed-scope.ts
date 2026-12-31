import { resolveOrgTelemetryScope } from '@/lib/teams/org-telemetry-scope';

import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import {
  requireMembership,
  resolveTeamMemberUserIds,
  TeamServiceError,
} from '@/lib/teams/team-service';
import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import { memoizeStreamAccess } from '@/lib/realtime/revalidate-memo';

export function createFeedScopeRevalidator(
  userId: number,
  orgExternalId: string,
  teamExternalId: string | null,
  nowMs: () => number = () => Date.now(),
  expectedScope?: TelemetryRollupScope,
): () => Promise<boolean> {
  return memoizeStreamAccess(
    () =>
      isFeedScopeStillAuthorized(
        userId,
        orgExternalId,
        teamExternalId,
        expectedScope,
      ),
    nowMs,
  );
}

export async function isFeedScopeStillAuthorized(
  userId: number,
  orgExternalId: string,
  teamExternalId: string | null,
  expectedScope?: TelemetryRollupScope,
): Promise<boolean> {
  try {
    const current = await resolveFeedScope(
      userId,
      orgExternalId,
      teamExternalId,
    );
    return (
      expectedScope === undefined ||
      JSON.stringify(current) === JSON.stringify(expectedScope)
    );
  } catch (error) {
    if (error instanceof TeamServiceError) {
      return false;
    }
    throw error;
  }
}

export async function resolveFeedScope(
  userId: number,
  orgExternalId: string,
  teamExternalId: string | null,
): Promise<TelemetryRollupScope> {
  if (!isUuid(orgExternalId)) {
    throw new TeamServiceError(404, 'Organization not found');
  }

  const membership = await requireMembership(userId, orgExternalId);
  if (membership.isPersonal && teamExternalId !== null) {
    throw new TeamServiceError(404, 'Sub-team not found');
  }

  const organizationId = membership.orgId;

  if (teamExternalId === null) {
    return resolveOrgTelemetryScope(membership);
  }

  if (!isUuid(teamExternalId)) {
    throw new TeamServiceError(404, 'Sub-team not found');
  }

  const team = await prisma.organizationTeam.findFirst({
    where: {
      externalId: teamExternalId,
      organizationId,
      users: { some: { userId } },
    },
    select: { id: true },
  });

  if (!team) {
    throw new TeamServiceError(404, 'Sub-team not found');
  }

  const memberUserIds = await resolveTeamMemberUserIds(team.id);
  return {
    kind: 'team-members',
    ownerOrganizationId: organizationId,
    ownerOrganizationTeamId: team.id,
    memberUserIds,
  };
}
