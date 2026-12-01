import {
  AgentConnectionEventType,
  AgentConnectionStatus,
} from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import {
  REVOCATION_RETENTION_MS,
  fromPrismaMcpServer,
  isAgentConnectionBrand,
  isConnectionEffectivelyExpired,
  isCanonicalIssuerUrl,
  serverForResourceUrl,
  storeError,
  storeOk,
  toPrismaMcpServer,
  type AuditSubject,
  type HostedMcpServer,
  type OAuthDb,
  type OAuthStoreResult,
  type PolicyToolCatalog,
} from './contract';
import { recordConnectionEvent, lifecycleAuditDetails } from './audit-events';
import {
  LOCKED_CONNECTION_INCLUDE,
  lockAndLoadAgentConnection,
  type LockedAgentConnection,
} from './connection-lock';
import { parseStoredConnectionPolicy } from './connection-policy-shape';
import { validateConnectionPolicy } from './connection-policy';
import { stageOrganizationInclusions } from './organization-inclusions';

type OwnerConnectionInput = {
  connectionExternalId: string;
  ownerUserId: number;
  expectedRevision?: number;
  now?: Date;
};

function subjectForConnection(connection: LockedAgentConnection): AuditSubject {
  return {
    userExternalId: connection.user.externalId,
    clientId: connection.oauthClient.clientId,
  };
}

/** A transaction must abort when a selected organization rejects admission. */
export class OrganizationInclusionRefusal extends Error {
  readonly code = 'invalid_policy' as const;

  constructor() {
    super('Selected organization does not allow outside agents');
    this.name = 'OrganizationInclusionRefusal';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => deepEqual(value, right[index]))
    );
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]),
    )
  );
}

async function findAndLockOwnedConnection(
  tx: OAuthDb,
  externalId: string,
  ownerUserId: number,
): Promise<LockedAgentConnection | null> {
  const identity = await tx.agentConnection.findUnique({
    where: { externalId },
    select: { id: true },
  });
  if (!identity) return null;

  const connection = await lockAndLoadAgentConnection(tx, identity.id);
  if (!connection || connection.userId !== ownerUserId) return null;
  return connection;
}

async function revokeConnectionTokens(
  tx: OAuthDb,
  connectionId: number,
  now: Date,
): Promise<void> {
  await tx.agentConnectionToken.updateMany({
    where: { agentConnectionId: connectionId, revokedAt: null },
    data: { revokedAt: now },
  });
  await tx.agentConnectionToken.updateMany({
    where: { agentConnectionId: connectionId },
    data: { retainedUntil: new Date(now.getTime() + REVOCATION_RETENTION_MS) },
  });
}

async function recordStatusTransition(
  tx: OAuthDb,
  connection: LockedAgentConnection,
  status: AgentConnectionStatus,
  now: Date,
): Promise<LockedAgentConnection> {
  const revokesTokens =
    status === AgentConnectionStatus.REVOKED ||
    status === AgentConnectionStatus.EXPIRED;
  const hadActiveFamily = connection.activeTokenFamilyId !== null;
  const updated = await tx.agentConnection.update({
    where: { id: connection.id },
    data: {
      status,
      revision: { increment: 1 },
      ...(revokesTokens
        ? { activeTokenFamilyId: null, tokenFamilyIdleExpiresAt: null }
        : {}),
    },
    include: LOCKED_CONNECTION_INCLUDE,
  });

  if (revokesTokens) {
    await revokeConnectionTokens(tx, connection.id, now);
  }

  const details = lifecycleAuditDetails(subjectForConnection(updated));
  await recordConnectionEvent(tx, {
    agentConnectionId: updated.id,
    eventType: AgentConnectionEventType.STATUS_CHANGED,
    revision: updated.revision,
    details,
  });
  if (revokesTokens && hadActiveFamily) {
    await recordConnectionEvent(tx, {
      agentConnectionId: updated.id,
      eventType: AgentConnectionEventType.TOKEN_FAMILY_REVOKED,
      revision: updated.revision,
      details,
    });
  }
  return updated;
}

/** Create a validated connection and its revision-1 audit event in `tx`. */
export async function createAgentConnection(
  tx: OAuthDb,
  input: {
    userId: number;
    oauthClientId: number;
    brand: string;
    server: HostedMcpServer;
    resourceUrl: string;
    issuerUrl: string;
    clientName: string;
    /** The owner's own name, already validated by `externalAgentLabelSchema`. */
    label: string | null;
    verified: boolean;
    redirectUri: string;
    metadataDocumentHost: string | null;
    policy: unknown;
    catalog: PolicyToolCatalog;
    audit: AuditSubject;
    now?: Date;
  },
): Promise<OAuthStoreResult<LockedAgentConnection>> {
  const now = input.now ?? new Date();
  const policyResult = validateConnectionPolicy(input.policy, {
    server: input.server,
    catalog: input.catalog,
    now,
  });
  if (!policyResult.ok) return policyResult;

  if (
    !isAgentConnectionBrand(input.brand) ||
    serverForResourceUrl(input.resourceUrl) !== input.server ||
    !isCanonicalIssuerUrl(input.issuerUrl) ||
    input.clientName.trim().length < 1 ||
    input.clientName.trim().length > 120 ||
    input.redirectUri.length < 1 ||
    input.redirectUri.length > 2048 ||
    (input.metadataDocumentHost !== null &&
      (input.metadataDocumentHost.length < 1 ||
        input.metadataDocumentHost.length > 253))
  ) {
    return storeError('invalid_request');
  }

  const expiresAt = policyResult.value.duration.expiresAt;
  const connection = await tx.agentConnection.create({
    data: {
      userId: input.userId,
      oauthClientId: input.oauthClientId,
      brand: input.brand,
      server: toPrismaMcpServer(input.server),
      resourceUrl: input.resourceUrl,
      issuerUrl: input.issuerUrl,
      clientName: input.clientName.trim(),
      label: input.label,
      verified: input.verified,
      redirectUri: input.redirectUri,
      metadataDocumentHost: input.metadataDocumentHost,
      revision: 1,
      status: AgentConnectionStatus.ACTIVE,
      policy: policyResult.value,
      expiresAt: expiresAt === null ? null : new Date(expiresAt),
    },
    include: LOCKED_CONNECTION_INCLUDE,
  });
  await recordConnectionEvent(tx, {
    agentConnectionId: connection.id,
    eventType: AgentConnectionEventType.CONNECTION_CREATED,
    revision: connection.revision,
    details: lifecycleAuditDetails(input.audit),
  });
  const staged = await stageOrganizationInclusions(tx, {
    connection: {
      id: connection.id,
      userId: connection.userId,
      server: fromPrismaMcpServer(connection.server),
    },
    subject: subjectForConnection(connection),
    policy: policyResult.value,
    previousPolicy: null,
    catalog: input.catalog,
    now,
  });
  if (!staged.ok) throw new OrganizationInclusionRefusal();
  return storeOk(connection);
}

/** Find the newest live connection matching every authorization snapshot. */
export async function findReauthorizableConnection(
  tx: OAuthDb,
  input: {
    userId: number;
    oauthClientId: number;
    server: HostedMcpServer;
    brand: string;
    resourceUrl: string;
    issuerUrl: string;
    redirectUri: string;
    verified: boolean;
    metadataDocumentHost: string | null;
    now?: Date;
  },
): Promise<LockedAgentConnection | null> {
  const now = input.now ?? new Date();
  const candidates = await tx.agentConnection.findMany({
    where: {
      userId: input.userId,
      oauthClientId: input.oauthClientId,
      server: toPrismaMcpServer(input.server),
      brand: input.brand,
      resourceUrl: input.resourceUrl,
      issuerUrl: input.issuerUrl,
      redirectUri: input.redirectUri,
      verified: input.verified,
      metadataDocumentHost: input.metadataDocumentHost,
      status: AgentConnectionStatus.ACTIVE,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    include: LOCKED_CONNECTION_INCLUDE,
  });
  return (
    candidates.find(
      (candidate) => !isConnectionEffectivelyExpired(candidate, now),
    ) ?? null
  );
}

/** Replace a locked row's entire policy, without accepting partial merges. */
export async function replaceConnectionPolicy(
  tx: OAuthDb,
  input: {
    connection: LockedAgentConnection;
    policy: unknown;
    catalog: PolicyToolCatalog;
    accessWidened?: boolean;
    now?: Date;
  },
): Promise<OAuthStoreResult<LockedAgentConnection>> {
  const now = input.now ?? new Date();
  if (
    input.connection.status === AgentConnectionStatus.REVOKED ||
    input.connection.status === AgentConnectionStatus.EXPIRED ||
    isConnectionEffectivelyExpired(input.connection, now)
  ) {
    return storeError('failed_precondition');
  }

  const currentPolicy = parseStoredConnectionPolicy(
    input.connection.policy,
    fromPrismaMcpServer(input.connection.server),
  );
  if (!currentPolicy.ok) return currentPolicy;

  const nextPolicy = validateConnectionPolicy(input.policy, {
    server: fromPrismaMcpServer(input.connection.server),
    catalog: input.catalog,
    now,
    existingExpiresAt: currentPolicy.value.duration.expiresAt,
  });
  if (!nextPolicy.ok) return nextPolicy;

  if (deepEqual(currentPolicy.value, nextPolicy.value)) {
    return storeOk(input.connection);
  }

  const expiresAt = nextPolicy.value.duration.expiresAt;
  const updated = await tx.agentConnection.update({
    where: { id: input.connection.id },
    data: {
      policy: nextPolicy.value,
      expiresAt: expiresAt === null ? null : new Date(expiresAt),
      revision: { increment: 1 },
    },
    include: LOCKED_CONNECTION_INCLUDE,
  });
  const staged = await stageOrganizationInclusions(tx, {
    connection: {
      id: updated.id,
      userId: updated.userId,
      server: fromPrismaMcpServer(updated.server),
    },
    subject: subjectForConnection(updated),
    policy: nextPolicy.value,
    previousPolicy: currentPolicy.value,
    catalog: input.catalog,
    now,
  });
  if (!staged.ok) throw new OrganizationInclusionRefusal();
  await recordConnectionEvent(tx, {
    agentConnectionId: updated.id,
    eventType: AgentConnectionEventType.POLICY_CHANGED,
    revision: updated.revision,
    details: lifecycleAuditDetails(
      subjectForConnection(updated),
      'ok',
      input.accessWidened === undefined
        ? {}
        : { accessWidened: input.accessWidened },
    ),
  });
  return storeOk(updated);
}

/** Lock, check ownership/revision, then replace a connection's policy. */
export async function updateConnectionPolicy(input: {
  connectionExternalId: string;
  ownerUserId: number;
  expectedRevision: number;
  policy: unknown;
  catalog: PolicyToolCatalog;
  accessWidened?: boolean;
  /** Omitted keeps the owner's label; null removes it. */
  label?: string | null;
  now?: Date;
}): Promise<OAuthStoreResult<LockedAgentConnection>> {
  try {
    return await prisma.$transaction(async (tx) => {
      const connection = await findAndLockOwnedConnection(
        tx,
        input.connectionExternalId,
        input.ownerUserId,
      );
      if (!connection) return storeError('not_found');
      if (connection.revision !== input.expectedRevision) {
        return storeError('conflict');
      }
      const replaced = await replaceConnectionPolicy(tx, {
        connection,
        policy: input.policy,
        catalog: input.catalog,
        accessWidened: input.accessWidened,
        now: input.now,
      });
      if (
        !replaced.ok ||
        input.label === undefined ||
        input.label === replaced.value.label
      ) {
        return replaced;
      }
      // A label is the owner's display text, not access: it neither bumps the
      // revision nor records an audit event.
      return storeOk(
        await tx.agentConnection.update({
          where: { id: connection.id },
          data: { label: input.label },
          include: LOCKED_CONNECTION_INCLUDE,
        }),
      );
    });
  } catch (error) {
    if (error instanceof OrganizationInclusionRefusal) {
      return storeError(error.code);
    }
    throw error;
  }
}

/**
 * Move one owned connection to `desiredStatus` inside the caller's
 * transaction, under its row lock. Revoking a connection that is already
 * REVOKED or EXPIRED is a no-op that returns it unchanged, so a caller that
 * revokes as part of a larger change (CAN-7606 Slack supersede and unlink)
 * never fails on a connection someone else already ended.
 */
async function transitionOwnedConnectionInTx(
  tx: OAuthDb,
  input: OwnerConnectionInput,
  desiredStatus: AgentConnectionStatus,
): Promise<OAuthStoreResult<LockedAgentConnection>> {
  const now = input.now ?? new Date();
  const connection = await findAndLockOwnedConnection(
    tx,
    input.connectionExternalId,
    input.ownerUserId,
  );
  if (!connection) return storeError('not_found');
  if (
    input.expectedRevision !== undefined &&
    connection.revision !== input.expectedRevision
  ) {
    return storeError('conflict');
  }

  if (desiredStatus === AgentConnectionStatus.PAUSED) {
    if (connection.status === AgentConnectionStatus.PAUSED) {
      return storeOk(connection);
    }
    if (connection.status !== AgentConnectionStatus.ACTIVE) {
      return storeError('failed_precondition');
    }
  } else if (desiredStatus === AgentConnectionStatus.ACTIVE) {
    if (
      isConnectionEffectivelyExpired(connection, now) ||
      connection.status === AgentConnectionStatus.REVOKED ||
      connection.status === AgentConnectionStatus.EXPIRED
    ) {
      return storeError('failed_precondition');
    }
    if (connection.status === AgentConnectionStatus.ACTIVE) {
      return storeOk(connection);
    }
    if (connection.status !== AgentConnectionStatus.PAUSED) {
      return storeError('failed_precondition');
    }
  } else if (
    connection.status !== AgentConnectionStatus.ACTIVE &&
    connection.status !== AgentConnectionStatus.PAUSED
  ) {
    return storeError('failed_precondition');
  }

  return storeOk(
    await recordStatusTransition(tx, connection, desiredStatus, now),
  );
}

function transitionOwnedConnection(
  input: OwnerConnectionInput,
  desiredStatus: AgentConnectionStatus,
): Promise<OAuthStoreResult<LockedAgentConnection>> {
  return prisma.$transaction((tx) =>
    transitionOwnedConnectionInTx(tx, input, desiredStatus),
  );
}

/**
 * Revoke an owned connection in the caller's transaction: its status, every
 * token row and its active refresh-family pointer, with the audit events.
 * A connection already REVOKED or EXPIRED is left as is (`ok`). `ownerUserId`
 * is the connection's owner, which may differ from the acting account (a
 * Slack user moving to another account supersedes the old owner's link).
 */
export async function revokeConnectionInTx(
  tx: OAuthDb,
  input: { connectionExternalId: string; ownerUserId: number; now?: Date },
): Promise<OAuthStoreResult<LockedAgentConnection>> {
  const result = await transitionOwnedConnectionInTx(
    tx,
    input,
    AgentConnectionStatus.REVOKED,
  );
  if (result.ok || result.error !== 'failed_precondition') return result;
  const current = await findAndLockOwnedConnection(
    tx,
    input.connectionExternalId,
    input.ownerUserId,
  );
  if (
    current &&
    (current.status === AgentConnectionStatus.REVOKED ||
      current.status === AgentConnectionStatus.EXPIRED)
  ) {
    return storeOk(current);
  }
  return result;
}

/** Pause an active connection while preserving its token family. */
export function pauseConnection(
  input: OwnerConnectionInput,
): Promise<OAuthStoreResult<LockedAgentConnection>> {
  return transitionOwnedConnection(input, AgentConnectionStatus.PAUSED);
}

/** Resume a paused, non-expired connection. */
export function resumeConnection(
  input: OwnerConnectionInput,
): Promise<OAuthStoreResult<LockedAgentConnection>> {
  return transitionOwnedConnection(input, AgentConnectionStatus.ACTIVE);
}

/** Revoke a connection, all token rows and its active refresh-family pointer. */
export function revokeConnection(
  input: OwnerConnectionInput,
): Promise<OAuthStoreResult<LockedAgentConnection>> {
  return transitionOwnedConnection(input, AgentConnectionStatus.REVOKED);
}

/** Materialize due expiries one locked connection transaction at a time. */
export async function expireConnectionsDue(input: {
  now?: Date;
  limit: number;
}): Promise<number> {
  const now = input.now ?? new Date();
  if (!Number.isInteger(input.limit) || input.limit <= 0) return 0;

  const candidates = await prisma.agentConnection.findMany({
    where: {
      status: {
        in: [AgentConnectionStatus.ACTIVE, AgentConnectionStatus.PAUSED],
      },
      expiresAt: { lte: now },
    },
    take: input.limit,
    orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });

  let expiredCount = 0;
  for (const candidate of candidates) {
    const didExpire = await prisma.$transaction(async (tx) => {
      const connection = await lockAndLoadAgentConnection(tx, candidate.id);
      if (
        !connection ||
        (connection.status !== AgentConnectionStatus.ACTIVE &&
          connection.status !== AgentConnectionStatus.PAUSED) ||
        connection.expiresAt === null ||
        connection.expiresAt.getTime() > now.getTime()
      ) {
        return false;
      }
      await recordStatusTransition(
        tx,
        connection,
        AgentConnectionStatus.EXPIRED,
        now,
      );
      return true;
    });
    if (didExpire) expiredCount += 1;
  }
  return expiredCount;
}
