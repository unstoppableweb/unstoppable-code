import { after } from 'next/server';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const log = loggerFor('cloud-former-member-archive');

/**
 * Archive the cloud projects an organization owns in a former member's cloud
 * account (REG-3091), as desktop archives a removed member's private
 * projects. Each goes through the Archive the user would run: every live
 * repository worktree first (a READY one's archive job saves its changes,
 * runs teardown and stops its sandbox; an unfinished setup is cancelled),
 * then the project. A sleeping sandbox is never woken (that is billable), and
 * no choice an archive job stops for is made on the user's behalf; such a
 * worktree, and so its project, stays as it is, unlisted (the listings hide a
 * former member's projects). Every refusal is logged and the rest continue.
 */
export async function archiveFormerMemberCloudProjects(
  userId: number,
  organizationId: number,
): Promise<void> {
  const workspaces = await prisma.cloudWorkspace.findMany({
    where: {
      ownerOrganizationId: organizationId,
      account: { userId },
      archivedAt: null,
      purgedAt: null,
    },
    select: {
      externalId: true,
      worktrees: {
        where: { archivedAt: null, purgedAt: null },
        select: { externalId: true, state: true, lifecycleRevision: true },
      },
    },
  });
  if (workspaces.length === 0) return;
  // Loaded here: both reach the team service this is scheduled from.
  const [
    { archiveCloudWorktree, setCloudWorktreeLifecycle },
    { archiveWorkspace },
  ] = await Promise.all([
    import('./cloud-worktrees'),
    import('./cloud-service'),
  ]);
  for (const workspace of workspaces) {
    await Promise.all(
      workspace.worktrees.map(async (worktree): Promise<void> => {
        const expectedRevision = worktree.lifecycleRevision;
        try {
          switch (worktree.state) {
            case 'READY':
              // No one asked for it: it wakes nothing to save (CAN-6981).
              await archiveCloudWorktree(userId, worktree.externalId, {
                expectedRevision,
                system: true,
              });
              return;
            case 'CREATING':
            case 'FAILED':
              await setCloudWorktreeLifecycle(userId, worktree.externalId, {
                state: 'archived',
                expectedRevision,
                cancelProvisioning: true,
              });
              return;
            case 'ARCHIVED':
              await setCloudWorktreeLifecycle(userId, worktree.externalId, {
                state: 'archived',
                expectedRevision,
              });
              return;
            case 'ARCHIVING':
              return;
          }
        } catch (error) {
          log.warn('Could not archive a former member cloud worktree', {
            worktreeExternalId: worktree.externalId,
            error,
          });
        }
      }),
    );
    try {
      await archiveWorkspace(userId, workspace.externalId);
    } catch (error) {
      log.warn('Could not archive a former member cloud project', {
        workspaceExternalId: workspace.externalId,
        error,
      });
    }
  }
}

/**
 * Run {@link archiveFormerMemberCloudProjects} once the response is sent:
 * call it after the membership removal committed. Never affects the removal:
 * every failure, including failing to schedule, is logged and dropped.
 */
export function scheduleFormerMemberCloudProjectArchive(
  userId: number,
  organizationId: number,
): void {
  try {
    after(async (): Promise<void> => {
      try {
        await archiveFormerMemberCloudProjects(userId, organizationId);
      } catch (error) {
        log.warn('Archiving a former member cloud projects failed', {
          organizationId,
          error,
        });
      }
    });
  } catch (error) {
    log.warn('Could not schedule archiving former member cloud projects', {
      organizationId,
      error,
    });
  }
}
