import { UserStatus } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { fromPrismaMcpServer } from '@/lib/oauth-server/contract';
import { grantedScopes } from '@/lib/oauth-server/scopes';
import type { McpBearerResolution } from '@/lib/oauth-server/bearer';
import type { ServerAuthorizedToolContext } from './types';

export type McpPrincipal = {
  /** The endpoint supplies its origin and registry, and evaluates live feature gates. */
  context: Omit<
    ServerAuthorizedToolContext,
    'registry' | 'openFeatureGates' | 'db' | 'origin'
  >;
  flagUser: {
    email: string;
    externalId: string;
    name: string;
    role: string;
  };
};

/** Loads the current eligible user and OAuth client for a verified bearer. */
export async function loadMcpPrincipal(
  resolution: Extract<McpBearerResolution, { ok: true }>,
): Promise<McpPrincipal | null> {
  const connection = await prisma.agentConnection.findUnique({
    where: { id: resolution.connection.id },
    select: {
      user: {
        select: {
          id: true,
          externalId: true,
          email: true,
          name: true,
          role: true,
          status: true,
          isAnonymous: true,
          isServiceAccount: true,
        },
      },
      oauthClient: { select: { clientId: true } },
    },
  });

  if (
    !connection ||
    connection.user.status !== UserStatus.ACTIVE ||
    connection.user.isAnonymous ||
    connection.user.isServiceAccount
  ) {
    return null;
  }

  const { user, oauthClient } = connection;
  const server = fromPrismaMcpServer(resolution.connection.server);
  const context: Omit<
    ServerAuthorizedToolContext,
    'registry' | 'openFeatureGates' | 'db' | 'origin'
  > = {
    server,
    connection: {
      id: resolution.connection.id,
      externalId: resolution.connection.externalId,
      revision: resolution.connection.revision,
      status: resolution.paused ? 'paused' : 'active',
      expiresAt: resolution.connection.expiresAt,
      clientName: resolution.connection.clientName,
      label: resolution.connection.label,
      verified: resolution.connection.verified,
      createdAt: resolution.connection.createdAt,
    },
    policy: resolution.policy,
    grantedScopes: grantedScopes(resolution.policy, server),
    user: { id: user.id, externalId: user.externalId },
    clientId: oauthClient.clientId,
    now: new Date(),
  };

  return {
    context,
    flagUser: {
      email: user.email,
      externalId: user.externalId,
      name: user.name,
      role: user.role,
    },
  };
}
