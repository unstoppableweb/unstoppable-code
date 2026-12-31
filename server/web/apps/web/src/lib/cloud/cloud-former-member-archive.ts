import { after } from 'next/server';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const log = loggerFor('cloud-former-member-archive');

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
      await archiveWorkspace(userId, workspace.externalId, { system: true });
    } catch (error) {
      log.warn('Could not archive a former member cloud project', {
        workspaceExternalId: workspace.externalId,
        error,
      });
    }
  }
}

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
