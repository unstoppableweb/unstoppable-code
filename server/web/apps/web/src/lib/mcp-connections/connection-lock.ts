import type { Prisma } from '../../../generated/client';

/** A person's connection of one server configuration. */
export interface PersonalConnectionScope {
  readonly userId: number;
  readonly serverKey: string;
  readonly configId: string;
}

/** The advisory lock key serializing every write to one connection scope. */
export function personalConnectionLockKey(
  scope: PersonalConnectionScope,
): string {
  return `mcp-connection:${JSON.stringify([scope.userId, scope.serverKey, scope.configId])}`;
}

/**
 * Takes a person's connection write lock for the rest of `tx`, the lock its
 * removal takes before pruning the connection's selection refs. A writer that
 * also locks a cloud workspace takes this one first, as removal does.
 */
export async function lockPersonalConnection(
  tx: Prisma.TransactionClient,
  scope: PersonalConnectionScope,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${personalConnectionLockKey(scope)}, 0))`;
}
