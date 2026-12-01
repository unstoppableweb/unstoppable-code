import type { Prisma } from '../../../../../generated/client';

export type LiveRootChatReader = {
  readonly cloudChat: Pick<Prisma.TransactionClient['cloudChat'], 'findFirst'>;
};

/**
 * A worktree's live root chat: the task's group member, and the chat its new
 * chats join as tabs. Closing the root promotes a sibling, so this is not
 * always the worktree's reserved `rootChatExternalId`. Null when none is live.
 */
export async function liveWorktreeRootChatId(
  db: LiveRootChatReader,
  worktreeRowId: number,
): Promise<string | null> {
  const root = await db.cloudChat.findFirst({
    where: {
      cloudWorktreeId: worktreeRowId,
      taskChatExternalId: null,
      archivedAt: null,
      purgedAt: null,
      provisioningState: 'READY',
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { externalId: true },
  });
  return root?.externalId ?? null;
}
