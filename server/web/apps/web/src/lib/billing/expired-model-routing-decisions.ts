import { createHash } from 'node:crypto';
import { prisma } from '@/lib/prisma';

const BATCH_SIZE = 100;

function usageRequestIdOf(decision: {
  userId: number;
  requestId: string;
}): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(`${decision.userId}:${decision.requestId}`))
    .digest('hex');
  return `jev:${digest.slice(0, 48)}`;
}

export async function deleteExpiredModelRoutingDecisions(
  now = new Date(),
): Promise<number> {
  const expired = await prisma.modelRoutingDecision.findMany({
    where: { expiresAt: { lte: now } },
    orderBy: { id: 'asc' },
    take: BATCH_SIZE,
    select: { id: true, userId: true, requestId: true },
  });
  if (expired.length === 0) return 0;
  const pending = await prisma.coworkSessionPendingDebit.findMany({
    where: { usageRequestId: { in: expired.map(usageRequestIdOf) } },
    select: { usageRequestId: true },
  });
  const unsettled = new Set(pending.map((debit) => debit.usageRequestId));
  const deleted = await prisma.modelRoutingDecision.deleteMany({
    where: {
      id: {
        in: expired
          .filter((decision) => !unsettled.has(usageRequestIdOf(decision)))
          .map((decision) => decision.id),
      },
    },
  });
  return deleted.count;
}
