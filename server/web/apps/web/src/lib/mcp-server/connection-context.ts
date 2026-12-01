import { AgentConnectionStatus, UserStatus } from '../../../generated/client';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import {
  evaluateOpenFeatureGates,
  registryFeatureGates,
} from './feature-gates';
import {
  isMcpServerEnabledFor,
  isMcpServerEnabledForEnvironment,
} from '@/lib/feature-flags/mcp-server';
import { prisma } from '@/lib/prisma';
import {
  fromPrismaMcpServer,
  isConnectionEffectivelyExpired,
  type OAuthDb,
} from '@/lib/oauth-server/contract';
import { grantedScopes } from '@/lib/oauth-server/scopes';
import { parseStoredConnectionPolicy } from '@/lib/oauth-server/connection-policy-shape';
import type { ServerAuthorizedToolContext, ToolDefinition } from './types';

/**
 * Reloads the full authorization snapshot for a pending action. The
 * confirmation lifecycle calls this after locking the connection row so
 * execution never trusts a bearer-resolution or pending-action snapshot.
 * A paused connection remains addressable so callers can return the normal
 * `connection_paused` tool error; revoked or expired connections return null.
 */
export async function loadMcpConnectionContext(
  connectionId: number,
  registry: readonly ToolDefinition[],
  now: Date = new Date(),
  db?: OAuthDb,
): Promise<ServerAuthorizedToolContext | null> {
  const connection = await (db ?? prisma).agentConnection.findUnique({
    where: { id: connectionId },
    select: {
      id: true,
      externalId: true,
      server: true,
      revision: true,
      status: true,
      expiresAt: true,
      clientName: true,
      label: true,
      verified: true,
      createdAt: true,
      policy: true,
      resourceUrl: true,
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
      oauthClient: { select: { clientId: true, isEnabled: true } },
    },
  });

  if (
    connection === null ||
    connection.status === AgentConnectionStatus.REVOKED ||
    connection.status === AgentConnectionStatus.EXPIRED ||
    isConnectionEffectivelyExpired(connection, now) ||
    connection.user.status !== UserStatus.ACTIVE ||
    connection.user.isAnonymous ||
    connection.user.isServiceAccount ||
    !connection.oauthClient.isEnabled
  ) {
    return null;
  }

  const server = fromPrismaMcpServer(connection.server);
  const policy = parseStoredConnectionPolicy(connection.policy, server);
  if (!policy.ok) return null;

  const flagUser = {
    id: connection.user.id,
    externalId: connection.user.externalId,
    email: connection.user.email,
    name: connection.user.name,
    role: connection.user.role,
  };

  let enabled = false;
  try {
    const environmentEnabled = await isMcpServerEnabledForEnvironment();
    const userEnabled = await isMcpServerEnabledFor(
      await buildBrowserUserFeatureFlagContext(flagUser),
    );
    enabled = environmentEnabled && userEnabled;
  } catch {
    enabled = false;
  }
  if (!enabled) return null;

  const openFeatureGates = await evaluateOpenFeatureGates(
    flagUser,
    registryFeatureGates(registry),
  );

  return {
    server,
    connection: {
      id: connection.id,
      externalId: connection.externalId,
      revision: connection.revision,
      status:
        connection.status === AgentConnectionStatus.PAUSED
          ? 'paused'
          : 'active',
      expiresAt: connection.expiresAt,
      clientName: connection.clientName,
      label: connection.label,
      verified: connection.verified,
      createdAt: connection.createdAt,
    },
    policy: policy.value,
    grantedScopes: grantedScopes(policy.value, server),
    user: {
      id: connection.user.id,
      externalId: connection.user.externalId,
    },
    clientId: connection.oauthClient.clientId,
    origin: new URL(connection.resourceUrl).origin,
    now,
    ...(db === undefined ? {} : { db }),
    openFeatureGates,
    registry,
  };
}
