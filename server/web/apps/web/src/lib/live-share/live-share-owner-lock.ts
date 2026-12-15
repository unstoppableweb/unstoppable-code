import type { Prisma } from '../../../generated/client';

/** Advisory lock namespace serializing one owner's adds (the ticket number). */
const LIVE_SHARE_OWNER_LOCK = 10166;

/**
 * Holds the owner's live-share lock for the transaction. Adds, invite claims
 * and binding rechecks of one owner's shares take it, so a recheck that
 * revokes a share's people runs before or after an add, never beside it.
 */
export async function lockLiveShareOwner(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  ownerUserId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LIVE_SHARE_OWNER_LOCK}, ${ownerUserId})`;
}
