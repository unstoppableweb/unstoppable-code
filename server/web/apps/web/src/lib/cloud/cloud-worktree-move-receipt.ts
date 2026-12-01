// ---------------------------------------------------------------------------
// Add repository (Task 5b): old project-scoped requests for a moved worktree.
// Server-only.
//
// A committed combine (`CloudWorktreeCombine`, decision COMMIT) is the move
// receipt: the worktree, its chats and their ids stay, only their project
// changes. A request still scoped to the old project (a replayed create key,
// a stale chat create, an old project-qualified link) resolves through it to
// the typed `cloud-worktree-moved { worktreeId, projectId }`, and never
// recreates or reserves anything in the old project.
//
// The receipt alone authorizes nothing: the answer is given only to the
// worktree's owner as of now, re-checked live (the account's user, and a
// live member of the current project's owning organization), so a former
// member who still holds an old key learns nothing (Task 3's reservation-key
// replay does not re-check this). Anyone else gets null, which callers answer
// as not found, exactly as for a missing worktree.
// ---------------------------------------------------------------------------

import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import { assertCloudWorkOwner } from './cloud-work-owner';
import { CloudWorktreeError } from './cloud-worktree-errors';

/** Where a moved worktree is now. */
export interface CloudWorktreeMoveTarget {
  readonly worktreeId: string;
  /** The worktree's current project (a later combine's move is followed). */
  readonly projectId: string;
}

/**
 * Where `worktreeExternalId` is now, when a committed combine moved it out of
 * `sourceWorkspaceExternalId`, for its current owner; null otherwise.
 */
export async function readCloudWorktreeMove(
  userId: number,
  worktreeExternalId: string,
  sourceWorkspaceExternalId: string,
): Promise<CloudWorktreeMoveTarget | null> {
  if (!isUuid(worktreeExternalId) || !isUuid(sourceWorkspaceExternalId)) {
    return null;
  }
  const source = sourceWorkspaceExternalId.toLowerCase();
  // The receipt first: most foreign ids have none, and need no other read.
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

/** Throws `cloud-worktree-moved` when `readCloudWorktreeMove` finds the move. */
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
