import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import { assertCloudWorkOwner } from './cloud-work-owner';
import { CloudWorktreeError } from './cloud-worktree-errors';

export interface CloudWorktreeMoveTarget {
  readonly worktreeId: string;
  readonly projectId: string;
}

export async function readCloudWorktreeMove(
  userId: number,
  worktreeExternalId: string,
  sourceWorkspaceExternalId: string,
): Promise<CloudWorktreeMoveTarget | null> {
  if (!isUuid(worktreeExternalId) || !isUuid(sourceWorkspaceExternalId)) {
    return null;
  }
  const source = sourceWorkspaceExternalId.toLowerCase();
  const receipt = await prisma.cloudWorktreeCombine.findFirst({
    where: {
      worktree: { externalId: worktreeExternalId.toLowerCase() },
      sourceWorkspaceExternalId: source,
      decision: 'COMMIT',
    },
    select: { worktreeId: true },
  });
  if (receipt === null) return null;
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: receipt.worktreeId },
    select: {
      externalId: true,
      purgedAt: true,
      cloudWorkspace: {
        select: {
          externalId: true,
          purgedAt: true,
          ownerOrganization: { select: { id: true, externalId: true } },
          account: { select: { userId: true } },
        },
      },
    },
  });
  if (
    row === null ||
    row.purgedAt !== null ||
    row.cloudWorkspace.purgedAt !== null ||
    row.cloudWorkspace.account.userId !== userId ||
    row.cloudWorkspace.externalId === source
  ) {
    return null;
  }
  try {
    await assertCloudWorkOwner(userId, row.cloudWorkspace.ownerOrganization);
  } catch (error) {
    if (error instanceof WorkOwnerRefusedError) return null;
    throw error;
  }
  return {
    worktreeId: row.externalId,
    projectId: row.cloudWorkspace.externalId,
  };
}

export async function assertCloudWorktreeNotMoved(
  userId: number,
  worktreeExternalId: string,
  sourceWorkspaceExternalId: string,
): Promise<void> {
  const moved = await readCloudWorktreeMove(
    userId,
    worktreeExternalId,
    sourceWorkspaceExternalId,
  );
  if (moved !== null) {
    throw new CloudWorktreeError('cloud-worktree-moved', { details: moved });
  }
}
