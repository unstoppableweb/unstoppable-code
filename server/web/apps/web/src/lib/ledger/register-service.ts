import { createHash } from 'node:crypto';
import { isSameLedgerGlobalOwner } from '@canopy/protocol/canopy-core';
import {
  LEDGER_SYNC_LIMITS,
  toLedgerCanonicalJson,
  type LedgerScopeAudience,
  type LedgerScopeRegisterRequest,
  type LedgerScopeRegisterResponse,
  type LedgerWriterSession,
} from '@canopy/protocol/ledger-sync';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  hasSummariesProhibition,
  resolveRequestedAudience,
  resolveRequestedGlobalAudience,
  type LedgerResolvedAudience,
} from './audience';
import {
  LedgerSyncError,
  invalidLedgerRequest,
  ledgerScopeNotRegistered,
  ledgerScopeProhibited,
  ledgerStaleBinding,
  ledgerStaleWriter,
} from './errors';
import { globalOwnerColumns, pinnedGlobalOwner } from './global-owner';
import { DB_SCOPE_KIND } from './kinds';
import {
  isUniqueViolation,
  lockLedgerScope,
  type LockedLedgerScope,
} from './scope-lock';

/*
 * Binds a desktop Ledger scope to its owner (phase 12, E06, LD01, LD02).
 * Registration is idempotent for one writer session; a new session supersedes
 * the last with a new writer epoch, and a superseded session is refused,
 * whether or not it says which epoch it held. Each registration recomputes the scope's audience from the server's own records
 * and replaces what was stored: private removes organization visibility of
 * every entry, and an organization audience is leased for 72 hours.
 *
 * A global scope (version 2, CAN-4545) is pinned to the owner its first
 * successful registration claims, private or not; a later registration that
 * claims another owner is refused. Its organization audience is the owner's
 * organization while the writer belongs to it, kept in its own table, and
 * otherwise private: the registration never fails for want of membership.
 */

/** Attempts when two first registrations of one scope race. */
const REGISTER_ATTEMPTS = 2;

/** Fallback when the calling key has no recorded name. */
const UNNAMED_DEVICE_LABEL = 'Desktop';

type ScopeUser = Pick<CurrentCanopyApiUser, 'id' | 'externalId'> &
  Partial<Pick<CurrentCanopyApiUser, 'apiKeyId'>>;

/** The device label the desktop sent at sign-in, from its API key's name. */
async function deviceLabelFor(apiKeyId: number | undefined): Promise<string> {
  if (apiKeyId === undefined) return UNNAMED_DEVICE_LABEL;
  const key = await prisma.userApiKey.findUnique({
    where: { id: apiKeyId },
    select: { name: true },
  });
  const label = key?.name.trim() ?? '';
  return label.length > 0 ? label.slice(0, 256) : UNNAMED_DEVICE_LABEL;
}

/** Superseded sessions a scope remembers; older ones are forgotten. */
const SUPERSEDED_SESSIONS_KEPT = 16;

/** A session with its nonce spelled as the database returns a UUID. */
function canonicalSession(session: LedgerWriterSession): LedgerWriterSession {
  return { ...session, nonce: session.nonce.toLowerCase() };
}

function storedSession(scope: LockedLedgerScope): LedgerWriterSession {
  return {
    deviceId: scope.writerDeviceId,
    installationGeneration: scope.writerInstallationGeneration,
    nonce: scope.writerNonce,
  };
}

function sameSession(
  left: LedgerWriterSession,
  right: LedgerWriterSession,
): boolean {
  return (
    left.deviceId === right.deviceId &&
    left.installationGeneration === right.installationGeneration &&
    left.nonce === right.nonce
  );
}

/** What a scope keeps of a superseded session: 128 bits, naming no device. */
function sessionFingerprint(session: LedgerWriterSession): string {
  return createHash('sha256')
    .update(
      toLedgerCanonicalJson([
        session.deviceId,
        session.installationGeneration,
        session.nonce,
      ]),
      'utf8',
    )
    .digest('hex')
    .slice(0, 32);
}

function wireAudience(
  audience: LedgerResolvedAudience,
  expiresAt: Date,
): LedgerScopeAudience {
  switch (audience.kind) {
    case 'private':
      return { kind: 'private' };
    case 'organization':
      return {
        kind: 'organization',
        organizationId: audience.organizationExternalId,
        trackedWorkspaceId: audience.trackedWorkspaceExternalId,
        expiresAt: expiresAt.toISOString(),
      };
    case 'organization_global':
      return {
        kind: 'organization_global',
        organizationId: audience.organizationExternalId,
        expiresAt: expiresAt.toISOString(),
      };
  }
}

interface ScopeWriter {
  readonly writerEpoch: number;
  readonly supersededWriterSessions: string[];
}

/**
 * The writer a registration of an existing scope leaves it with: unchanged
 * for its current session, and the next epoch for a new one, whose
 * predecessor joins the superseded sessions. A session that held the scope
 * before another took it over is refused: by the epoch it sends, and by its
 * fingerprint when it sends none.
 */
function writerFor(
  existing: LockedLedgerScope,
  session: LedgerWriterSession,
  held: string | undefined,
): ScopeWriter {
  const current = storedSession(existing);
  if (sameSession(current, session)) {
    if (held !== undefined && held !== String(existing.writerEpoch)) {
      throw ledgerStaleWriter();
    }
    return existing;
  }
  if (
    held !== undefined ||
    existing.supersededWriterSessions.includes(sessionFingerprint(session))
  ) {
    throw ledgerStaleWriter();
  }
  return {
    writerEpoch: existing.writerEpoch + 1,
    supersededWriterSessions: [
      ...existing.supersededWriterSessions,
      sessionFingerprint(current),
    ].slice(-SUPERSEDED_SESSIONS_KEPT),
  };
}

/**
 * Replaces the scope's stored audience with the one just resolved. A task
 * scope's lives in the project audience table and a global scope's in its
 * own; private, or the other kind's audience, leaves neither.
 */
async function replaceAudience(
  tx: Prisma.TransactionClient,
  scopeId: number,
  audience: LedgerResolvedAudience,
  expiresAt: Date,
): Promise<void> {
  switch (audience.kind) {
    case 'private':
      // Narrowing removes organization visibility of every entry in the
      // scope, at once.
      await tx.ledgerScopeAudience.deleteMany({ where: { scopeId } });
      await tx.ledgerGlobalScopeAudience.deleteMany({ where: { scopeId } });
      return;
    case 'organization': {
      const lease = {
        organizationId: audience.organizationId,
        trackedWorkspaceId: audience.trackedWorkspaceId,
        expiresAt,
      };
      await tx.ledgerScopeAudience.upsert({
        where: { scopeId },
        create: { scopeId, ...lease },
        update: lease,
      });
      return;
    }
    case 'organization_global': {
      const lease = { organizationId: audience.organizationId, expiresAt };
      await tx.ledgerGlobalScopeAudience.upsert({
        where: { scopeId },
        create: { scopeId, ...lease },
        update: lease,
      });
      return;
    }
  }
}

interface RegisteredScope {
  readonly id: number;
  readonly writerEpoch: number;
  readonly acknowledgedSequence: bigint;
}

/**
 * The owner a global registration claims, or null for a task scope. The first
 * registration pins it, and a later one must claim the same.
 */
function claimedOwnerColumns(
  request: LedgerScopeRegisterRequest,
): ReturnType<typeof globalOwnerColumns> | null {
  return request.scopeKind === 'global'
    ? globalOwnerColumns(request.globalOwner)
    : null;
}

/** Creates the scope, or moves an existing one to this writer session. */
async function bindWriter(
  tx: Prisma.TransactionClient,
  user: ScopeUser,
  request: LedgerScopeRegisterRequest,
  deviceLabel: string,
): Promise<RegisteredScope> {
  const session = canonicalSession(request.session);
  const kind = DB_SCOPE_KIND[request.scopeKind];
  const writer = {
    writerDeviceId: session.deviceId,
    writerInstallationGeneration: session.installationGeneration,
    writerNonce: session.nonce,
    deviceLabel,
  };
  const existing = await lockLedgerScope(tx, request.ledgerId);
  if (existing === null) {
    return tx.ledgerScope.create({
      data: {
        externalId: request.ledgerId,
        userId: user.id,
        kind,
        ...writer,
        ...claimedOwnerColumns(request),
      },
      select: { id: true, writerEpoch: true, acknowledgedSequence: true },
    });
  }
  // Another account's scope reads as unknown: an ID probe learns nothing.
  if (existing.userId !== user.id) throw ledgerScopeNotRegistered();
  if (existing.kind !== kind) {
    throw invalidLedgerRequest('A scope cannot change kind.');
  }
  if (request.scopeKind === 'global') {
    const pinned = pinnedGlobalOwner(existing);
    // A Personal scope never becomes an organization's, nor the reverse,
    // nor one organization's another's.
    if (
      pinned === null ||
      !isSameLedgerGlobalOwner(pinned, request.globalOwner)
    ) {
      throw invalidLedgerRequest('A scope cannot change owner.');
    }
  }
  const { writerEpoch, supersededWriterSessions } = writerFor(
    existing,
    session,
    request.writerEpoch,
  );
  await tx.ledgerScope.update({
    where: { id: existing.id },
    data: { ...writer, writerEpoch, supersededWriterSessions },
  });
  return {
    id: existing.id,
    writerEpoch,
    acknowledgedSequence: existing.acknowledgedSequence,
  };
}

async function registerInTransaction(
  tx: Prisma.TransactionClient,
  user: ScopeUser,
  request: LedgerScopeRegisterRequest,
  audience: LedgerResolvedAudience,
  deviceLabel: string,
  now: Date,
): Promise<LedgerScopeRegisterResponse> {
  const scope = await bindWriter(tx, user, request, deviceLabel);
  const expiresAt = new Date(
    now.getTime() + LEDGER_SYNC_LIMITS.audienceLeaseMs,
  );
  await replaceAudience(tx, scope.id, audience, expiresAt);
  return {
    ledgerId: request.ledgerId,
    writerEpoch: String(scope.writerEpoch),
    acknowledgedSequence: scope.acknowledgedSequence.toString(),
    audience: wireAudience(audience, expiresAt),
  };
}

/**
 * Removes the organization audience of a scope the account owns, whichever
 * kind of scope it is.
 */
export async function dropLedgerScopeAudiences(
  user: Pick<ScopeUser, 'id'>,
  ledgerId: string,
): Promise<void> {
  const where = { scope: { externalId: ledgerId, userId: user.id } };
  await prisma.ledgerScopeAudience.deleteMany({ where });
  await prisma.ledgerGlobalScopeAudience.deleteMany({ where });
}

/** The audience the request may apply, by its scope's kind. */
function resolveAudience(
  user: ScopeUser,
  request: LedgerScopeRegisterRequest,
): Promise<LedgerResolvedAudience> {
  return request.scopeKind === 'global'
    ? resolveRequestedGlobalAudience(
        user,
        request.audience,
        request.globalOwner,
      )
    : resolveRequestedAudience(user, request.audience, request.scopeKind);
}

/** Registers or reconfirms a scope for the calling account. */
export async function registerLedgerScope(
  user: ScopeUser,
  request: LedgerScopeRegisterRequest,
  now: Date = new Date(),
  /** A server-side writer's own label (CAN-6422); a device's comes from its key. */
  writerLabel?: string,
): Promise<LedgerScopeRegisterResponse> {
  if (request.accountId !== user.externalId) throw ledgerStaleBinding();
  if (await hasSummariesProhibition(user.id)) {
    await dropLedgerScopeAudiences(user, request.ledgerId);
    throw ledgerScopeProhibited();
  }
  let audience: LedgerResolvedAudience;
  try {
    audience = await resolveAudience(user, request);
  } catch (error) {
    // An audience the mirror can no longer derive does not stay in place
    // until its lease runs out.
    if (
      error instanceof LedgerSyncError &&
      error.code === 'ledger_audience_forbidden'
    ) {
      await dropLedgerScopeAudiences(user, request.ledgerId);
    }
    throw error;
  }
  const deviceLabel = writerLabel ?? (await deviceLabelFor(user.apiKeyId));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction((tx) =>
        registerInTransaction(tx, user, request, audience, deviceLabel, now),
      );
    } catch (error) {
      // A concurrent first registration created the row: register again.
      if (!isUniqueViolation(error) || attempt >= REGISTER_ATTEMPTS)
        throw error;
    }
  }
}
