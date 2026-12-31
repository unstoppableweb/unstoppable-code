import { Prisma } from '../../../generated/client';
import { loggerFor } from '@/lib/logger';
import { getSessionCeilingCredits } from './session-token-config';

const logger = loggerFor('llm-proxy-delegation-tree-budget');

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

export async function lockCoreSessionSpend(
  tx: Prisma.TransactionClient,
  coreSessionId: string,
): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${coreSessionId}, 0))
  `;
}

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

export async function readDelegationTreeBudget(
  tx: Prisma.TransactionClient,
  tree: DelegationTreeKey,
): Promise<DelegationTreeBudget | null> {
  return tx.cloudDelegationTreeBudget.findUnique({
    where: { userId_rootCoreSessionId: tree },
    select: { ceilingCredits: true, spentCredits: true },
  });
}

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

export async function ensureDelegationTreeBudget(
  tx: Prisma.TransactionClient,
  tree: DelegationTreeKey,
): Promise<EnsureDelegationTreeBudgetResult> {
  await lockCoreSessionSpend(tx, tree.rootCoreSessionId);
  if (await readDelegationTreeBudget(tx, tree)) return 'ready';
  const root = await tx.userApiKey.findFirst({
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
