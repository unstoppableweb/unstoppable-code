import { Prisma } from '../../../generated/client';
import { loggerFor } from '@/lib/logger';
import { getSessionCeilingCredits } from './session-token-config';

const logger = loggerFor('llm-proxy-delegation-tree-budget');

/**
 * The budget a session's spend counts against besides its own ceiling
 * (CAN-6297): the tree of a delegated child, or the session's own tree when it
 * is a root. Most sessions are roots of no tree; their key matches no row.
 */
export interface DelegationTreeKey {
  userId: number;
  rootCoreSessionId: string;
}

export interface DelegationTreeBudget {
  ceilingCredits: Prisma.Decimal;
  spentCredits: Prisma.Decimal;
}

export type EnsureDelegationTreeBudgetResult =
  | 'ready'
  | 'root_unknown'
  | 'root_is_child';

/**
 * The per-session advisory lock shared by token mint and rotation, budget
 * creation and every session spend change. Lock order: a receipt row, then
 * this lock for the session itself, then its tree root's, then `user_api_keys`,
 * then the tree budget row.
 */
export async function lockCoreSessionSpend(
  tx: Prisma.TransactionClient,
  coreSessionId: string,
): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${coreSessionId}, 0))
  `;
}

/**
 * Take the locks a spend change on this session needs before it touches
 * `user_api_keys`: the session's own and, for a delegated child, its root's.
 * Returns the tree to charge. The tree reference is read only from the token
 * row, which Core's mint set; nothing a session sends can name or change it.
 * Holding the root's lock orders this debit against budget creation, so a root
 * debit lands either in the seed or on the row, never between them.
 */
export async function lockSessionSpend(
  tx: Prisma.TransactionClient,
  input: { apiKeyId: number | null; coreSessionId: string | null },
): Promise<DelegationTreeKey | null> {
  const { coreSessionId } = input;
  if (coreSessionId === null) return null;
  await lockCoreSessionSpend(tx, coreSessionId);
  const select = {
    id: true,
    userId: true,
    delegationRootCoreSessionId: true,
  } as const;
  // Retention cleanup may have deleted the token a receipt names; every token
  // of one session carries the same tree reference, so the newest one answers.
  const token =
    (input.apiKeyId === null
      ? null
      : await tx.userApiKey.findFirst({
          where: {
            id: input.apiKeyId,
            source: 'COWORK_SESSION',
            coreSessionId,
          },
          select,
        })) ??
    (await tx.userApiKey.findFirst({
      where: { source: 'COWORK_SESSION', coreSessionId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select,
    }));
  if (!token) return null;
  const root = token.delegationRootCoreSessionId;
  if (root !== null) await lockCoreSessionSpend(tx, root);
  // Guest merge re-owns tokens and tree budgets together without these
  // advisory locks, so the owner read above may be stale by now. Lock the
  // token row and read its owner again: a merge that got there first has
  // committed both moves, and a later one waits for this transaction.
  // Lock order is unchanged: advisory locks, then user_api_keys, then the
  // budget row, as guest merge takes keys before budgets.
  const owners = await tx.$queryRaw<Array<{ userId: number }>>`
    SELECT "user_id" AS "userId" FROM "user_api_keys"
    WHERE "id" = ${token.id}
    FOR UPDATE
  `;
  return {
    userId: owners[0]?.userId ?? token.userId,
    rootCoreSessionId: root ?? coreSessionId,
  };
}

/** The tree's budget row, or null when the session belongs to no tree. */
export async function readDelegationTreeBudget(
  tx: Prisma.TransactionClient,
  tree: DelegationTreeKey,
): Promise<DelegationTreeBudget | null> {
  return tx.cloudDelegationTreeBudget.findUnique({
    where: { userId_rootCoreSessionId: tree },
    select: { ceilingCredits: true, spentCredits: true },
  });
}

/**
 * Add a spend change to the tree's budget, if it has one. Called with the
 * locks from `lockSessionSpend` held and after the token row's own change.
 * Like the session accumulator, a positive change records spend already
 * incurred and is never refused; only admission refuses (see
 * `reserveSessionSpendWithReceipt`). A release never takes the tree below zero.
 */
export async function adjustDelegationTreeSpend(
  tx: Prisma.TransactionClient,
  tree: DelegationTreeKey,
  credits: Prisma.Decimal,
): Promise<void> {
  if (credits.eq(0)) return;
  const where = {
    userId: tree.userId,
    rootCoreSessionId: tree.rootCoreSessionId,
  };
  if (credits.gt(0)) {
    await tx.cloudDelegationTreeBudget.updateMany({
      where,
      data: { spentCredits: { increment: credits } },
    });
    return;
  }
  const released = credits.negated();
  const decremented = await tx.cloudDelegationTreeBudget.updateMany({
    where: { ...where, spentCredits: { gte: released } },
    data: { spentCredits: { decrement: released } },
  });
  if (decremented.count > 0) return;
  // The seed counts every reservation the root held when the row was made, so
  // a release larger than the recorded spend means drift. Clamp rather than
  // fail: refusing would strand the session's own reconciliation.
  const clamped = await tx.cloudDelegationTreeBudget.updateMany({
    where: { ...where, spentCredits: { lt: released } },
    data: { spentCredits: 0 },
  });
  if (clamped.count > 0) {
    logger.warn('Delegation tree spend release exceeded recorded spend', {
      rootCoreSessionId: tree.rootCoreSessionId,
      releasedCredits: released.toString(),
    });
  }
}

/**
 * Create the tree's budget row once, before its first child can spend. Holds
 * the root session's advisory lock while it reads the root's spend for the
 * seed and inserts the row, so a concurrent root debit is either counted in
 * the seed or waits and then finds the row. The ceiling is the root session's
 * own, so the whole tree, root included, spends no more than one chat.
 *
 * `root_unknown`: this owner has no token for the root session, so the tree
 * can't be anchored to it. `root_is_child`: the named root is itself a
 * delegated child; nested trees are not supported.
 */
export async function ensureDelegationTreeBudget(
  tx: Prisma.TransactionClient,
  tree: DelegationTreeKey,
): Promise<EnsureDelegationTreeBudgetResult> {
  await lockCoreSessionSpend(tx, tree.rootCoreSessionId);
  if (await readDelegationTreeBudget(tx, tree)) return 'ready';
  const root = await tx.userApiKey.findFirst({
    // Expired tokens are still the root's spend accumulator; see the mint.
    where: {
      userId: tree.userId,
      source: 'COWORK_SESSION',
      coreSessionId: tree.rootCoreSessionId,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      sessionSpentCredits: true,
      sessionCeilingCredits: true,
      delegationRootCoreSessionId: true,
    },
  });
  if (!root) return 'root_unknown';
  if (root.delegationRootCoreSessionId !== null) return 'root_is_child';
  await tx.cloudDelegationTreeBudget.create({
    data: {
      userId: tree.userId,
      rootCoreSessionId: tree.rootCoreSessionId,
      ceilingCredits: root.sessionCeilingCredits ?? getSessionCeilingCredits(),
      spentCredits: root.sessionSpentCredits,
    },
  });
  return 'ready';
}

/**
 * Delete the trees rooted at these sessions and the member rows that bind
 * sessions to them, with the purge of the chats they belong to (CAN-6298).
 * Until then the budget row outlives the root's tokens on purpose (see
 * `ensureDelegationTreeBudget`). Core session ids are globally unique, so the
 * ids alone name the rows.
 */
export async function deleteDelegationTrees(
  tx: Prisma.TransactionClient,
  coreSessionIds: readonly string[],
): Promise<void> {
  const ids = coreSessionIds.filter((id) => id !== '');
  if (ids.length === 0) return;
  await tx.cloudDelegationTreeMember.deleteMany({
    where: {
      OR: [{ rootCoreSessionId: { in: ids } }, { coreSessionId: { in: ids } }],
    },
  });
  await tx.cloudDelegationTreeBudget.deleteMany({
    where: { rootCoreSessionId: { in: ids } },
  });
}
