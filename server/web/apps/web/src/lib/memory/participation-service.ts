import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';
import {
  organizationDataSharingOwner,
  PRESENT_TRANSCRIPT_BODY,
  recentDataSharingWindow,
} from '@/lib/telemetry/recent-data-sharing';
import { isOrganizationMemoryEnabled } from '@/lib/feature-flags/organization-memory';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { canEditMemorySettings } from '@/lib/teams/team-permissions';
import {
  requireMembership,
  resolveOrgMember,
  TeamServiceError,
} from '@/lib/teams/team-service';
import type { MemoryParticipationMember } from '@canopy/protocol';

const logger = loggerFor('memory-participation-service');

/**
 * Authorize an org OWNER/ADMIN to read or write org-memory participation.
 *
 * The single chokepoint for both the list and the toggle. The rollout flag
 * answers first, so an org the flag never turned on gets "not found".
 */
async function authorizeMemorySettings(
  userId: number,
  orgExternalId: string,
): Promise<{ orgId: number; orgExternalId: string }> {
  const membership = await requireMembership(userId, orgExternalId);
  assertNotPersonalOrganization(membership);
  if (!(await isOrganizationMemoryEnabled(membership.orgExternalId))) {
    throw new TeamServiceError(404, 'Organization memory not found');
  }
  if (!canEditMemorySettings(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to edit memory participation',
    );
  }
  return {
    orgId: membership.orgId,
    orgExternalId: membership.orgExternalId,
  };
}

export async function listMemoryParticipation(
  user: { id: number },
  orgId: string,
): Promise<{ members: MemoryParticipationMember[] }> {
  const authorized = await authorizeMemorySettings(user.id, orgId);
  const memberships = await prisma.organizationUser.findMany({
    where: { organizationId: authorized.orgId },
    select: {
      role: true,
      memoryExcluded: true,
      nameOverride: true,
      user: {
        select: {
          id: true,
          externalId: true,
          name: true,
          email: true,
        },
      },
    },
    orderBy: { user: { name: 'asc' } },
  });

  const contributors = await prisma.transcriptTurn.findMany({
    where: {
      createdByUserId: { in: memberships.map((member) => member.user.id) },
      startedAt: recentDataSharingWindow(new Date()),
      eventType: { in: ['WORKTREE_CHAT', 'WORKTREE_PLAN_CHAT'] },
      memoryExcluded: false,
      NOT: {
        worktree: {
          workspace: {
            trackedBinding: {
              is: { trackedWorkspace: { privateMemory: true } },
            },
          },
        },
      },
      AND: [
        organizationDataSharingOwner(authorized.orgId),
        PRESENT_TRANSCRIPT_BODY,
      ],
    },
    select: { createdByUserId: true },
    distinct: ['createdByUserId'],
  });
  const contributing = new Set(
    contributors.map((turn) => turn.createdByUserId),
  );
  return {
    members: memberships.map((membership) => ({
      userId: membership.user.externalId,
      name: membership.nameOverride ?? membership.user.name,
      email: membership.user.email,
      role: membership.role,
      memoryEnabled: !membership.memoryExcluded,
      contributingRecently: contributing.has(membership.user.id),
    })),
  };
}

export async function setMemoryParticipation(
  user: { id: number },
  orgId: string,
  memberId: string,
  input: { enabled: boolean },
): Promise<{ memoryEnabled: boolean }> {
  const authorized = await authorizeMemorySettings(user.id, orgId);
  const target = await resolveOrgMember(authorized.orgId, memberId);
  const updated = await prisma.$transaction(async (tx) => {
    // Organization first, like every membership writer: the membership trigger
    // takes it anyway, but only after locking this row.
    await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${authorized.orgId} FOR UPDATE`;
    const membership = await tx.organizationUser.update({
      where: {
        organizationId_userId: {
          organizationId: authorized.orgId,
          userId: target.userId,
        },
      },
      data: { memoryExcluded: !input.enabled },
      select: { memoryExcluded: true },
    });

    if (!input.enabled) {
      // Expire facts with no remaining participating source. The flag update
      // above runs first in this transaction, so the toggled member already
      // counts as excluded here. Sources with an unknown actor (NULL) count as
      // participating — we cannot attribute them, so we never expire on their
      // account. Keep this predicate in sync with the sweep in
      // src/worker/memory-worker.ts (expireFullyExcludedFacts).
      await tx.$executeRaw`
        UPDATE memory_facts f SET expired_at = now()
        WHERE f.organization_id = ${authorized.orgId}
          AND f.expired_at IS NULL
          AND EXISTS (
            SELECT 1 FROM memory_fact_sources s
            WHERE s.fact_id = f.id AND s.actor_user_id = ${target.userId}
          )
          AND NOT EXISTS (
            SELECT 1 FROM memory_fact_sources s
            LEFT JOIN organization_users ou
              ON ou.organization_id = f.organization_id
             AND ou.user_id = s.actor_user_id
            WHERE s.fact_id = f.id
              AND (s.actor_user_id IS NULL OR ou.memory_excluded IS NOT TRUE)
          )
      `;
    }

    return membership;
  });
  const memoryEnabled = !updated.memoryExcluded;

  logger.info('Organization memory participation changed', {
    organizationId: authorized.orgExternalId,
    actorUserId: user.id,
    targetUserId: target.userId,
    memoryEnabled,
  });

  return { memoryEnabled };
}
