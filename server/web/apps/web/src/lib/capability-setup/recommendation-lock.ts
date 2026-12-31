import type { Prisma } from '../../../generated/client';

const RECOMMENDATION_LOCK_NAMESPACE = 1380142404;

export async function lockOrganizationRecommendations(
  db: Prisma.TransactionClient,
  organizationId: number,
  mode: 'exclusive' | 'shared',
): Promise<void> {
  if (mode === 'exclusive')
    await db.$executeRaw`SELECT pg_advisory_xact_lock(${RECOMMENDATION_LOCK_NAMESPACE}::int, ${organizationId}::int)`;
  else
    await db.$executeRaw`SELECT pg_advisory_xact_lock_shared(${RECOMMENDATION_LOCK_NAMESPACE}::int, ${organizationId}::int)`;
}

export async function tryLockOrganizationRecommendations(
  db: Prisma.TransactionClient,
  organizationId: number,
): Promise<boolean> {
  const rows = await db.$queryRaw<readonly { locked: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(${RECOMMENDATION_LOCK_NAMESPACE}::int, ${organizationId}::int) AS locked`;
  return rows[0]?.locked === true;
}
