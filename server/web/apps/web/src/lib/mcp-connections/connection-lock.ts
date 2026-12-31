import type { Prisma } from '../../../generated/client';

export interface PersonalConnectionScope {
  readonly userId: number;
  readonly serverKey: string;
  readonly configId: string;
}

export function personalConnectionLockKey(
  scope: PersonalConnectionScope,
): string {
  return `mcp-connection:${JSON.stringify([scope.userId, scope.serverKey, scope.configId])}`;
}

export async function lockPersonalConnection(
  tx: Prisma.TransactionClient,
  scope: PersonalConnectionScope,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${personalConnectionLockKey(scope)}, 0))`;
}
