import {
  isMemoryNoteOriginBlocked,
  type MemoryOriginPolicy,
} from '@canopy/protocol/memory-sync';
import type { Prisma } from '../../../generated/client';
import { isMemoryOriginBlocked } from './settings-service';

export async function cloudIneligibleNoteIds(
  tx: Prisma.TransactionClient,
  scope: { readonly id: number; readonly kind: 'USER' | 'PROJECT' },
  noteIds: readonly string[],
): Promise<string[]> {
  if (noteIds.length === 0) return [];
  const pending = await tx.memoryNote.findMany({
    where: {
      memoryScopeId: scope.id,
      externalId: { in: [...noteIds] },
      state: 'PENDING',
    },
    select: { externalId: true, originOrganizationId: true },
  });
  const blockedOrigins = new Set<string>();
  if (scope.kind === 'USER') {
    const origins = new Set(
      pending.flatMap((note) =>
        note.originOrganizationId === null ? [] : [note.originOrganizationId],
      ),
    );
    for (const origin of origins) {
      if (await isMemoryOriginBlocked(origin, tx)) blockedOrigins.add(origin);
    }
  }
  const policy: MemoryOriginPolicy = {
    scopeKind: scope.kind === 'USER' ? 'user' : 'project',
    blockedOriginOrganizationIds: blockedOrigins,
  };
  const eligible = new Set(
    pending
      .filter(
        (note) => !isMemoryNoteOriginBlocked(policy, note.originOrganizationId),
      )
      .map((note) => note.externalId),
  );
  return noteIds.filter((noteId) => !eligible.has(noteId));
}
