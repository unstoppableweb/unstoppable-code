import {
  appendMemoryChange,
  lockMemoryScopeById,
} from '@/lib/memory-sync/scope-store';
import type { Prisma } from '../../../../generated/client';

/*
 * Memory effects of a cloud project identity change (contract section 21.6,
 * D20). They run in the identity change's own transaction, so a project and
 * its memory never disagree about where the project went.
 */

export type ProjectMemoryMoveOutcome = 'none' | 'rekeyed' | 'merge_pending';

/**
 * Memory follows the project ID (D20): the user's scope for `fromProjectId`
 * is re-keyed to the destination project, and its devices learn it from a
 * `scope_updated` change. When the user already has a scope for the
 * destination, both are kept as they are: the moved lifecycle event tells the
 * desktop to merge the source scope into the destination through the
 * first-enable merge flow (CAN-5191), and the source scope stays keyed to
 * its old project until then.
 */
export async function moveProjectMemory(
  tx: Prisma.TransactionClient,
  input: {
    userId: number;
    fromProjectId: string;
    to: { id: number; externalId: string };
    at: Date;
  },
): Promise<ProjectMemoryMoveOutcome> {
  const source = await tx.memoryScope.findFirst({
    where: {
      userId: input.userId,
      kind: 'PROJECT',
      projectExternalId: input.fromProjectId,
    },
    select: { id: true },
  });
  if (source === null) return 'none';
  const locked = await lockMemoryScopeById(tx, source.id);
  if (locked === null) return 'none';
  const destination = await tx.memoryScope.findFirst({
    where: {
      userId: input.userId,
      kind: 'PROJECT',
      projectExternalId: input.to.externalId,
    },
    select: { id: true },
  });
  if (destination !== null) return 'merge_pending';
  await tx.memoryScope.update({
    where: { id: locked.id },
    data: {
      projectExternalId: input.to.externalId,
      trackedWorkspaceId: input.to.id,
      orphanedAt: null,
    },
  });
  await appendMemoryChange(tx, locked, { kind: 'SCOPE_UPDATED', at: input.at });
  return 'rekeyed';
}

/**
 * A deleted project's scopes stay, detached from it, so retention starts
 * their orphan clock (kept 180 days, contract section 28 item 3) and the user
 * can still export or delete them.
 */
export async function orphanProjectMemory(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
): Promise<number> {
  const result = await tx.memoryScope.updateMany({
    where: { trackedWorkspaceId },
    data: { trackedWorkspaceId: null },
  });
  return result.count;
}
