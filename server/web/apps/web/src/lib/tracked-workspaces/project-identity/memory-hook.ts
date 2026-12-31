import {
  appendMemoryChange,
  lockMemoryScopeById,
} from '@/lib/memory-sync/scope-store';
import type { Prisma } from '../../../../generated/client';

export type ProjectMemoryMoveOutcome = 'none' | 'rekeyed' | 'merge_pending';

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
