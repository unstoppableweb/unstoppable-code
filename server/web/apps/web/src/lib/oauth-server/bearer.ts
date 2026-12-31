import {
  AgentConnectionStatus,
  AgentConnectionTokenKind,
  OAuthClientKind,
  type AgentConnection,
} from '../../../generated/client';
import {
  checkBearerAuthFailureLimit,
  createSharedBearerLookup,
  recordBearerAuthFailure,
  recordBearerAuthSuccess,
  recordBearerAuthRefusal,
} from '@/lib/auth/bearer-auth-failure-limit';
import { prisma } from '@/lib/prisma';
import {
  fromPrismaMcpServer,
  isConnectionEffectivelyExpired,
  toPrismaMcpServer,
  type ConnectionPolicy,
  type HostedMcpServer,
} from './contract';
import { parseStoredConnectionPolicy } from './connection-policy-shape';
import { credentialKindOf, hashCredential } from './credentials';

export type McpBearerResolution =
  | {
      ok: true;
      connection: AgentConnection;
      token: {
        id: number;
        externalId: string;
        familyId: string;
        expiresAt: Date;
      };
      policy: ConnectionPolicy;
      paused: boolean;
    }
  | { ok: false; reason: 'throttled'; retryAfterSeconds: number }
  | {
      ok: false;
      reason:
        | 'missing'
        | 'malformed'
        | 'unknown'
        | 'wrong_kind'
        | 'expired'
        | 'revoked'
        | 'wrong_resource'
        | 'connection_revoked'
        | 'connection_expired'
        | 'client_disabled'
        | 'invalid_policy';
    };

type BearerEndpoint = {
  server: HostedMcpServer;
  resourceUrl: string;
  issuerUrl: string;
  brand: string;
};

function failure(
  reason: Exclude<
    Extract<McpBearerResolution, { ok: false }>['reason'],
    'throttled'
  >,
): McpBearerResolution {
  return { ok: false, reason };
}

function loadAccessToken(tokenHash: string) {
  return prisma.agentConnectionToken.findUnique({
    where: { tokenHash },
    include: {
      agentConnection: {
        include: {
          oauthClient: { select: { isEnabled: true, kind: true } },
        },
      },
    },
  });
}

const accessTokenLookup =
  createSharedBearerLookup<Awaited<ReturnType<typeof loadAccessToken>>>();

export async function resolveMcpBearer(input: {
  request: Request;
  authorization: string | null;
  endpoint: BearerEndpoint;
  now?: Date;
}): Promise<McpBearerResolution> {
  if (input.authorization === null || input.authorization.length === 0) {
    return failure('missing');
  }

  const match = /^Bearer ([^\s]+)$/i.exec(input.authorization);
  if (!match || match[0].length !== input.authorization.length) {
    return failure('malformed');
  }
  const credential = match[1];
  if (credential === undefined) return failure('malformed');

  const kind = credentialKindOf(credential);
  if (kind === null) return failure('malformed');
  if (kind !== 'access_token') return failure('wrong_kind');

  const gate = checkBearerAuthFailureLimit(input.request, credential);
  if (gate.limited)
    return {
      ok: false,
      reason: 'throttled',
      retryAfterSeconds: gate.retryAfterSeconds,
    };
  const token = await accessTokenLookup(gate.attempt, '', () =>
    loadAccessToken(hashCredential(credential)),
  );
  if (!token) {
    recordBearerAuthFailure(gate.attempt);
    return failure('unknown');
  }
  const now = input.now ?? new Date();
  const refused =
    token.kind === AgentConnectionTokenKind.REFRESH
      ? 'wrong_kind'
      : token.revokedAt !== null
        ? 'revoked'
        : token.expiresAt.getTime() <= now.getTime()
          ? 'expired'
          : null;
  if (refused !== null) {
    recordBearerAuthRefusal(gate.attempt);
    return failure(refused);
  }
  recordBearerAuthSuccess(gate.attempt);

  const { oauthClient, ...connection } = token.agentConnection;
  if (
    connection.resourceUrl !== input.endpoint.resourceUrl ||
    connection.issuerUrl !== input.endpoint.issuerUrl ||
    connection.brand !== input.endpoint.brand ||
    connection.server !== toPrismaMcpServer(input.endpoint.server)
  ) {
    return failure('wrong_resource');
  }
  if (connection.status === AgentConnectionStatus.REVOKED) {
    return failure('connection_revoked');
  }
  if (
    connection.status === AgentConnectionStatus.EXPIRED ||
    isConnectionEffectivelyExpired(connection, now)
  ) {
    return failure('connection_expired');
  }
  if (!oauthClient.isEnabled) return failure('client_disabled');
  if (oauthClient.kind === OAuthClientKind.FIRST_PARTY) {
    return failure('client_disabled');
  }

  const server = fromPrismaMcpServer(connection.server);
  const policy = parseStoredConnectionPolicy(connection.policy, server);
  if (!policy.ok) return failure('invalid_policy');

  return {
    ok: true,
    connection,
    token: {
      id: token.id,
      externalId: token.externalId,
      familyId: token.familyId,
      expiresAt: token.expiresAt,
    },
    policy: policy.value,
    paused: connection.status === AgentConnectionStatus.PAUSED,
  };
}

export async function touchConnectionLastUsed(
  connectionId: number,
  now: Date = new Date(),
): Promise<void> {
  await prisma.agentConnection.updateMany({
    where: {
      id: connectionId,
      OR: [
        { lastUsedAt: null },
        { lastUsedAt: { lt: new Date(now.getTime() - 60_000) } },
      ],
    },
    data: { lastUsedAt: now },
  });
}
