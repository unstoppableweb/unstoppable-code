import { resolveOrgTelemetryScope } from '@/lib/teams/org-telemetry-scope';
// ---------------------------------------------------------------------------
// Feed scope resolution + authz (CAN-373).
//
// The team activity feed is readable by ANY member of the organization
// (roleRank >= MEMBER — no elevated role). The default scope is the whole
// organization; an optional `teamId` query param narrows to a sub-team the
// caller belongs to. Non-members and unknown orgs are both 404 so membership
// is not leaked.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import {
  requireMembership,
  resolveTeamMemberUserIds,
  TeamServiceError,
} from '@/lib/teams/team-service';
import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';
import { memoizeStreamAccess } from '@/lib/realtime/revalidate-memo';

/**
 * Whether an ALREADY-CONNECTED subscriber may still receive this scope, for the
 * SSE keepalive re-check (`streamRealtime`'s `revalidate`).
 *
 * Deliberately implemented by re-running {@link resolveFeedScope} rather than by
 * re-checking membership alone: a second, narrower predicate here would silently
 * stop matching the connect-time one the first time either side gained a
 * condition. Losing membership mid-stream closes the connection.
 *
 * Only a definitive `TeamServiceError` (404 non-member / unknown org) is a
 * refusal. Anything else — a DB blip — propagates, and the caller
 * treats it as "keep the connection and retry next tick" so an outage cannot
 * disconnect every subscriber at once.
 */
/**
 * A per-connection memo of {@link isFeedScopeStillAuthorized}.
 *
 * Bound to ONE stream (the caller holds it for the connection's lifetime), never
 * module-level: a shared cache would let one member's authorization answer a
 * different member's tick. The full `resolveFeedScope` is a membership query
 * and, on team scope, a sub-team query, on the same resolver every telemetry
 * ingest runs, so a yes is reused at the stream cadence of
 * {@link memoizeStreamAccess}.
 */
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

  // Team-scoped feed: the caller must belong to the sub-team, and the sub-team
  // must belong to the resolved org.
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

  // Team scope = the activity of that team's members (union of ORGANIZATION-
  // and TEAM-shared records they authored), not records explicitly TEAM-shared.
  const memberUserIds = await resolveTeamMemberUserIds(team.id);
  return {
    kind: 'team-members',
    ownerOrganizationId: organizationId,
    ownerOrganizationTeamId: team.id,
    memberUserIds,
  };
}
