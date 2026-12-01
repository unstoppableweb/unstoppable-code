import { Prisma } from '../../../generated/client';
import type { OAuthDb } from './contract';

export const LOCKED_CONNECTION_INCLUDE = {
  user: { select: { externalId: true } },
  oauthClient: { select: { clientId: true, isEnabled: true } },
} satisfies Prisma.AgentConnectionInclude;

export type LockedAgentConnection = Prisma.AgentConnectionGetPayload<{
  include: typeof LOCKED_CONNECTION_INCLUDE;
}>;

/**
 * Lock one `agent_connections` row, then read it. This is the one lock order
 * for every connection and token-family writer (code exchange, rotation,
 * revoke, pause/resume, policy edits, expiry and idle-family sweeps): lock the
 * connection first, then make every authoritative read inside the lock.
 * Returns null when the row does not exist.
 */
export async function lockAndLoadAgentConnection(
  tx: OAuthDb,
  agentConnectionId: number,
): Promise<LockedAgentConnection | null> {
  const rows = await tx.$queryRaw<Array<{ id: number }>>(
    Prisma.sql`SELECT id FROM agent_connections WHERE id = ${agentConnectionId} FOR UPDATE`,
  );
  if (rows.length !== 1) return null;
  return tx.agentConnection.findUnique({
    where: { id: agentConnectionId },
    include: LOCKED_CONNECTION_INCLUDE,
  });
}
