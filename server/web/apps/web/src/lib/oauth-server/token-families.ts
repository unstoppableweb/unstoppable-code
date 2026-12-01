import { randomUUID } from 'node:crypto';
import {
  AgentConnectionEventType,
  AgentConnectionStatus,
  AgentConnectionTokenKind,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  ACCESS_TOKEN_TTL_MS,
  ACCESS_TOKEN_TTL_SECONDS,
  EVENT_RETENTION_MS,
  REFRESH_FAMILY_IDLE_TTL_MS,
  REVOCATION_RETENTION_MS,
  fromPrismaMcpServer,
  isConnectionEffectivelyExpired,
  storeError,
  storeOk,
  type AuditSubject,
  type OAuthDb,
  type OAuthIssuerBinding,
  type OAuthStoreResult,
} from './contract';
import { recordConnectionEvent, lifecycleAuditDetails } from './audit-events';
import {
  lockAndLoadAgentConnection,
  type LockedAgentConnection,
} from './connection-lock';
import {
  credentialKindOf,
  hashCredential,
  mintCredential,
} from './credentials';
import { parseStoredConnectionPolicy } from './connection-policy-shape';
import {
  grantedScopeString,
  grantedScopes,
  normalizeLegacyTasksScopes,
  parseScopeParameter,
  sameScopeSet,
} from './scopes';

export type TokenExchangeResult = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
  connectionExternalId: string;
  familyId: string;
};

export type IssueTokenFamilyInput = {
  connection: LockedAgentConnection;
  now?: Date;
};

export type IssuedTokenFamily = {
  accessToken: string;
  refreshToken: string;
  familyId: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
};

export type RotateRefreshTokenInput = {
  refreshToken: string;
  clientId: string;
  resource: string;
  scope?: string;
  issuer: OAuthIssuerBinding;
  now?: Date;
};

export type RevokeTokenInput = {
  token: string;
  clientId: string;
  tokenTypeHint?: 'access_token' | 'refresh_token';
  issuer: OAuthIssuerBinding;
  now?: Date;
};

export type ExpireIdleTokenFamiliesInput = {
  now?: Date;
  limit: number;
};

export type PurgeExpiredCredentialRecordsInput = {
  now?: Date;
  limit: number;
};

function auditSubject(connection: LockedAgentConnection): AuditSubject {
  return {
    userExternalId: connection.user.externalId,
    clientId: connection.oauthClient.clientId,
  };
}

/** Revoke the family's live rows; returns how many were newly revoked. */
async function revokeFamilyRows(
  tx: OAuthDb,
  connectionId: number,
  familyId: string,
  now: Date,
  extendAlreadyRevoked: boolean,
): Promise<number> {
  const retainedUntil = new Date(now.getTime() + REVOCATION_RETENTION_MS);
  const revoked = await tx.agentConnectionToken.updateMany({
    where: { agentConnectionId: connectionId, familyId, revokedAt: null },
    data: { revokedAt: now, retainedUntil },
  });
  if (extendAlreadyRevoked) {
    await tx.agentConnectionToken.updateMany({
      where: {
        agentConnectionId: connectionId,
        familyId,
        revokedAt: { not: null },
      },
      data: { retainedUntil },
    });
  }
  return revoked.count;
}

async function recordFamilyRevoked(
  tx: OAuthDb,
  connection: LockedAgentConnection,
): Promise<void> {
  await recordConnectionEvent(tx, {
    agentConnectionId: connection.id,
    eventType: AgentConnectionEventType.TOKEN_FAMILY_REVOKED,
    revision: connection.revision,
    details: lifecycleAuditDetails(auditSubject(connection)),
  });
}

async function clearFamilyPointer(
  tx: OAuthDb,
  connectionId: number,
  familyId: string,
): Promise<void> {
  await tx.agentConnection.updateMany({
    where: { id: connectionId, activeTokenFamilyId: familyId },
    data: { activeTokenFamilyId: null, tokenFamilyIdleExpiresAt: null },
  });
}

async function revokeFamilyAndClearPointer(
  tx: OAuthDb,
  connection: LockedAgentConnection,
  familyId: string,
  now: Date,
  extendAlreadyRevoked: boolean,
): Promise<void> {
  await revokeFamilyRows(
    tx,
    connection.id,
    familyId,
    now,
    extendAlreadyRevoked,
  );
  await clearFamilyPointer(tx, connection.id, familyId);
}

export async function issueTokenFamily(
  tx: OAuthDb,
  input: IssueTokenFamilyInput,
): Promise<IssuedTokenFamily> {
  const now = input.now ?? new Date();
  const connection = input.connection;
  if (connection.activeTokenFamilyId !== null) {
    await revokeFamilyRows(
      tx,
      connection.id,
      connection.activeTokenFamilyId,
      now,
      false,
    );
    await recordFamilyRevoked(tx, connection);
  }

  const familyId = randomUUID();
  const accessCredential = mintCredential('access_token');
  const refreshCredential = mintCredential('refresh_token');
  const accessExpiresAt = new Date(now.getTime() + ACCESS_TOKEN_TTL_MS);
  const refreshExpiresAt = new Date(now.getTime() + REFRESH_FAMILY_IDLE_TTL_MS);
  await tx.agentConnectionToken.create({
    data: {
      agentConnectionId: connection.id,
      tokenHash: accessCredential.hash,
      kind: AgentConnectionTokenKind.ACCESS,
      familyId,
      generation: 0,
      expiresAt: accessExpiresAt,
      retainedUntil: accessExpiresAt,
    },
  });
  await tx.agentConnectionToken.create({
    data: {
      agentConnectionId: connection.id,
      tokenHash: refreshCredential.hash,
      kind: AgentConnectionTokenKind.REFRESH,
      familyId,
      generation: 0,
      expiresAt: refreshExpiresAt,
      retainedUntil: refreshExpiresAt,
    },
  });
  await tx.agentConnection.update({
    where: { id: connection.id },
    data: {
      activeTokenFamilyId: familyId,
      tokenFamilyIdleExpiresAt: refreshExpiresAt,
    },
  });
  await recordConnectionEvent(tx, {
    agentConnectionId: connection.id,
    eventType: AgentConnectionEventType.TOKEN_ISSUED,
    revision: connection.revision,
    details: lifecycleAuditDetails(auditSubject(connection)),
  });
  return {
    accessToken: accessCredential.value,
    refreshToken: refreshCredential.value,
    familyId,
    accessExpiresAt,
    refreshExpiresAt,
  };
}

async function detectRefreshReuse(
  tx: OAuthDb,
  connection: LockedAgentConnection,
  familyId: string,
  now: Date,
): Promise<void> {
  await revokeFamilyAndClearPointer(tx, connection, familyId, now, true);
  await recordConnectionEvent(tx, {
    agentConnectionId: connection.id,
    eventType: AgentConnectionEventType.TOKEN_REUSE_DETECTED,
    revision: connection.revision,
    details: lifecycleAuditDetails(auditSubject(connection)),
  });
  await recordFamilyRevoked(tx, connection);
}

async function nextGeneration(
  tx: OAuthDb,
  connectionId: number,
  familyId: string,
  kind: AgentConnectionTokenKind,
): Promise<number> {
  const aggregate = await tx.agentConnectionToken.aggregate({
    where: { agentConnectionId: connectionId, familyId, kind },
    _max: { generation: true },
  });
  return (aggregate._max.generation ?? -1) + 1;
}

export async function rotateRefreshToken(
  input: RotateRefreshTokenInput,
): Promise<OAuthStoreResult<TokenExchangeResult>> {
  if (credentialKindOf(input.refreshToken) !== 'refresh_token') {
    return storeError('invalid_grant');
  }

  const now = input.now ?? new Date();
  const tokenHash = hashCredential(input.refreshToken);
  return prisma.$transaction(async (tx) => {
    const locatedToken = await tx.agentConnectionToken.findUnique({
      where: { tokenHash },
    });
    if (
      !locatedToken ||
      locatedToken.kind !== AgentConnectionTokenKind.REFRESH
    ) {
      return storeError('invalid_grant');
    }

    const connection = await lockAndLoadAgentConnection(
      tx,
      locatedToken.agentConnectionId,
    );
    if (!connection) return storeError('invalid_grant');

    const token = await tx.agentConnectionToken.findUnique({
      where: { id: locatedToken.id },
    });
    if (
      !token ||
      token.tokenHash !== tokenHash ||
      token.kind !== AgentConnectionTokenKind.REFRESH
    ) {
      return storeError('invalid_grant');
    }

    if (
      input.clientId !== connection.oauthClient.clientId ||
      // A disabled client keeps nothing: its refresh tokens stop rotating.
      !connection.oauthClient.isEnabled ||
      input.issuer.brand !== connection.brand ||
      input.issuer.issuerUrl !== connection.issuerUrl
    ) {
      return storeError('invalid_grant');
    }
    // RFC 8707: the right client asking for another resource is a target
    // error, not a dead grant. Nothing is consumed.
    if (input.resource !== connection.resourceUrl) {
      return storeError('invalid_target');
    }

    if (token.consumedAt !== null) {
      if (
        token.familyId === connection.activeTokenFamilyId &&
        connection.tokenFamilyIdleExpiresAt !== null &&
        connection.tokenFamilyIdleExpiresAt.getTime() > now.getTime()
      ) {
        await detectRefreshReuse(tx, connection, token.familyId, now);
      }
      return storeError('invalid_grant');
    }

    if (
      token.revokedAt !== null ||
      token.expiresAt.getTime() <= now.getTime() ||
      token.familyId !== connection.activeTokenFamilyId ||
      connection.tokenFamilyIdleExpiresAt === null ||
      connection.tokenFamilyIdleExpiresAt.getTime() <= now.getTime() ||
      connection.status === AgentConnectionStatus.REVOKED ||
      connection.status === AgentConnectionStatus.EXPIRED ||
      isConnectionEffectivelyExpired(connection, now)
    ) {
      return storeError('invalid_grant');
    }

    const server = fromPrismaMcpServer(connection.server);
    const parsedPolicy = parseStoredConnectionPolicy(connection.policy, server);
    if (!parsedPolicy.ok) return storeError('invalid_grant');
    if (input.scope !== undefined) {
      const parsedRequestedScopes = parseScopeParameter(input.scope);
      const requestedScopes =
        parsedRequestedScopes === null
          ? null
          : normalizeLegacyTasksScopes(parsedRequestedScopes, server);
      if (
        requestedScopes === null ||
        !sameScopeSet(
          requestedScopes,
          grantedScopes(parsedPolicy.value, server),
        )
      ) {
        return storeError('invalid_scope');
      }
    }

    const consumed = await tx.agentConnectionToken.updateMany({
      where: {
        id: token.id,
        consumedAt: null,
        revokedAt: null,
        expiresAt: { gt: now },
      },
      data: { consumedAt: now },
    });
    if (consumed.count !== 1) {
      if (
        token.familyId === connection.activeTokenFamilyId &&
        connection.tokenFamilyIdleExpiresAt !== null &&
        connection.tokenFamilyIdleExpiresAt.getTime() > now.getTime()
      ) {
        await detectRefreshReuse(tx, connection, token.familyId, now);
      }
      return storeError('invalid_grant');
    }

    const familyId = token.familyId;
    const accessCredential = mintCredential('access_token');
    const refreshCredential = mintCredential('refresh_token');
    const accessExpiresAt = new Date(now.getTime() + ACCESS_TOKEN_TTL_MS);
    const refreshExpiresAt = new Date(
      now.getTime() + REFRESH_FAMILY_IDLE_TTL_MS,
    );
    const accessGeneration = await nextGeneration(
      tx,
      connection.id,
      familyId,
      AgentConnectionTokenKind.ACCESS,
    );
    const refreshGeneration = await nextGeneration(
      tx,
      connection.id,
      familyId,
      AgentConnectionTokenKind.REFRESH,
    );
    await tx.agentConnectionToken.create({
      data: {
        agentConnectionId: connection.id,
        tokenHash: accessCredential.hash,
        kind: AgentConnectionTokenKind.ACCESS,
        familyId,
        generation: accessGeneration,
        expiresAt: accessExpiresAt,
        retainedUntil: accessExpiresAt,
      },
    });
    await tx.agentConnectionToken.create({
      data: {
        agentConnectionId: connection.id,
        tokenHash: refreshCredential.hash,
        kind: AgentConnectionTokenKind.REFRESH,
        familyId,
        generation: refreshGeneration,
        expiresAt: refreshExpiresAt,
        retainedUntil: refreshExpiresAt,
      },
    });
    await tx.agentConnectionToken.updateMany({
      where: {
        agentConnectionId: connection.id,
        familyId,
        kind: AgentConnectionTokenKind.REFRESH,
      },
      data: { retainedUntil: refreshExpiresAt },
    });
    await tx.agentConnection.update({
      where: { id: connection.id },
      data: { tokenFamilyIdleExpiresAt: refreshExpiresAt },
    });
    await recordConnectionEvent(tx, {
      agentConnectionId: connection.id,
      eventType: AgentConnectionEventType.TOKEN_ROTATED,
      revision: connection.revision,
      details: lifecycleAuditDetails(auditSubject(connection)),
    });
    return storeOk({
      accessToken: accessCredential.value,
      refreshToken: refreshCredential.value,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      scope: grantedScopeString(parsedPolicy.value, server),
      connectionExternalId: connection.externalId,
      familyId,
    });
  });
}

export async function revokeToken(input: RevokeTokenInput): Promise<void> {
  // RFC 7009 requires an indistinguishable no-op for unknown or malformed
  // values. The hint is deliberately not an authorization decision.
  const tokenKind = credentialKindOf(input.token);
  if (tokenKind !== 'access_token' && tokenKind !== 'refresh_token') return;

  const now = input.now ?? new Date();
  const tokenHash = hashCredential(input.token);
  await prisma.$transaction(async (tx) => {
    const locatedToken = await tx.agentConnectionToken.findUnique({
      where: { tokenHash },
    });
    if (!locatedToken) return;
    const connection = await lockAndLoadAgentConnection(
      tx,
      locatedToken.agentConnectionId,
    );
    if (!connection) return;
    const token = await tx.agentConnectionToken.findUnique({
      where: { id: locatedToken.id },
    });
    if (!token || token.tokenHash !== tokenHash) return;
    if (
      input.clientId !== connection.oauthClient.clientId ||
      input.issuer.brand !== connection.brand ||
      input.issuer.issuerUrl !== connection.issuerUrl
    ) {
      return;
    }

    if (token.kind === AgentConnectionTokenKind.ACCESS) {
      await tx.agentConnectionToken.updateMany({
        where: { id: token.id, revokedAt: null },
        data: {
          revokedAt: now,
          retainedUntil: new Date(now.getTime() + REVOCATION_RETENTION_MS),
        },
      });
      return;
    }

    // A repeat revoke of an already-dead family is not a transition: no event
    // and no retention extension, so stale tokens cannot keep tombstones alive.
    const revoked = await revokeFamilyRows(
      tx,
      connection.id,
      token.familyId,
      now,
      false,
    );
    await clearFamilyPointer(tx, connection.id, token.familyId);
    if (revoked > 0) await recordFamilyRevoked(tx, connection);
  });
}

function boundedLimit(limit: number): number {
  return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
}

export async function expireIdleTokenFamilies(
  input: ExpireIdleTokenFamiliesInput,
): Promise<number> {
  const now = input.now ?? new Date();
  const limit = boundedLimit(input.limit);
  if (limit === 0) return 0;

  const candidates = await prisma.agentConnection.findMany({
    where: {
      activeTokenFamilyId: { not: null },
      tokenFamilyIdleExpiresAt: { lte: now },
    },
    select: { id: true },
    orderBy: { tokenFamilyIdleExpiresAt: 'asc' },
    take: limit,
  });
  let revokedCount = 0;
  for (const candidate of candidates) {
    const revoked = await prisma.$transaction(async (tx) => {
      const connection = await lockAndLoadAgentConnection(tx, candidate.id);
      if (
        !connection ||
        connection.activeTokenFamilyId === null ||
        connection.tokenFamilyIdleExpiresAt === null ||
        connection.tokenFamilyIdleExpiresAt.getTime() > now.getTime()
      ) {
        return false;
      }
      const familyId = connection.activeTokenFamilyId;
      await revokeFamilyAndClearPointer(tx, connection, familyId, now, true);
      await recordFamilyRevoked(tx, connection);
      return true;
    });
    if (revoked) revokedCount += 1;
  }
  return revokedCount;
}

export async function purgeExpiredCredentialRecords(
  input: PurgeExpiredCredentialRecordsInput,
): Promise<{ tokens: number; codes: number; events: number }> {
  const now = input.now ?? new Date();
  const limit = boundedLimit(input.limit);
  if (limit === 0) return { tokens: 0, codes: 0, events: 0 };
  const codeCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const eventCutoff = new Date(now.getTime() - EVENT_RETENTION_MS);

  const candidates = await prisma.agentConnectionToken.findMany({
    where: { retainedUntil: { lt: now } },
    select: { id: true, agentConnectionId: true },
    take: limit,
  });
  const idsByConnection = new Map<number, number[]>();
  for (const candidate of candidates) {
    const ids = idsByConnection.get(candidate.agentConnectionId) ?? [];
    ids.push(candidate.id);
    idsByConnection.set(candidate.agentConnectionId, ids);
  }
  let deletedTokens = 0;
  for (const [connectionId, ids] of idsByConnection) {
    // Same lock order as rotation, which extends tombstone retention under the
    // connection lock: a spent refresh hash is never deleted while a rotation
    // of its family is in flight, so a later replay is still detected.
    deletedTokens += await prisma.$transaction(async (tx) => {
      const connection = await lockAndLoadAgentConnection(tx, connectionId);
      if (!connection) return 0;
      const activeFamilyId = connection.activeTokenFamilyId;
      const deleted = await tx.agentConnectionToken.deleteMany({
        where: {
          agentConnectionId: connectionId,
          id: { in: ids },
          retainedUntil: { lt: now },
          // Never drop the live family's spent refresh hashes, whatever the
          // clocks say: they are only reclaimed after the idle sweep or a
          // revoke retires the family, so a replay is always detected.
          ...(activeFamilyId === null
            ? {}
            : {
                NOT: {
                  familyId: activeFamilyId,
                  kind: AgentConnectionTokenKind.REFRESH,
                },
              }),
        },
      });
      return deleted.count;
    });
  }

  return prisma.$transaction(async (tx) => {
    const codes = await tx.oAuthAuthorizationCode.findMany({
      where: { expiresAt: { lt: codeCutoff } },
      select: { id: true },
      take: limit,
    });
    const events = await tx.agentConnectionEvent.findMany({
      where: { createdAt: { lt: eventCutoff } },
      select: { id: true },
      take: limit,
    });
    const deletedCodes =
      codes.length === 0
        ? 0
        : (
            await tx.oAuthAuthorizationCode.deleteMany({
              where: {
                id: { in: codes.map((code) => code.id) },
                expiresAt: { lt: codeCutoff },
              },
            })
          ).count;
    const deletedEvents =
      events.length === 0
        ? 0
        : (
            await tx.agentConnectionEvent.deleteMany({
              where: {
                id: { in: events.map((event) => event.id) },
                createdAt: { lt: eventCutoff },
              },
            })
          ).count;
    return {
      tokens: deletedTokens,
      codes: deletedCodes,
      events: deletedEvents,
    };
  });
}
