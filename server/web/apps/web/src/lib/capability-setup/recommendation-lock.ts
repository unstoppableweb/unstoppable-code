import type { Prisma } from '../../../generated/client';

/** Advisory lock namespace for an organization's recommended connectors. */
const RECOMMENDATION_LOCK_NAMESPACE = 1380142404;

/**
 * Serializes, per organization, the setup writes that change recommendations
 * (exclusive) against each other and against dismissals or project activations
 * (shared), so each cleanup or bulk update reads committed state. Held until
 * the transaction ends.
 */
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

/**
 * Nonblocking exclusive variant used by bulk recommendation writes so
 * contended requests release their pooled DB connection immediately instead of
 * queueing behind an active update.
 */
export async function tryLockOrganizationRecommendations(
  db: Prisma.TransactionClient,
  organizationId: number,
): Promise<boolean> {
  const rows = await db.$queryRaw<readonly { locked: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(${RECOMMENDATION_LOCK_NAMESPACE}::int, ${organizationId}::int) AS locked`;
  return rows[0]?.locked === true;
}
