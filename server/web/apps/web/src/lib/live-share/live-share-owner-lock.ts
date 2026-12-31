import type { Prisma } from '../../../generated/client';

const LIVE_SHARE_OWNER_LOCK = 10166;

export async function lockLiveShareOwner(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  ownerUserId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LIVE_SHARE_OWNER_LOCK}, ${ownerUserId})`;
}
