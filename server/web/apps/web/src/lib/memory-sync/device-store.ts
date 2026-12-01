import { randomUUID } from 'node:crypto';
import {
  MEMORY_SYNC_QUOTAS,
  type MemoryDeviceRegisterRequest,
} from '@canopy/protocol/memory-sync';
import { prisma } from '@/lib/prisma';
import { isUniqueConstraintError } from '@/lib/prisma-serializable';
import { Prisma } from '../../../generated/client';
import { memorySyncFailure, type MemorySyncFailure } from './results';
import { isMemoryUuid, MEMORY_SCOPE_TRANSACTION } from './scope-store';

/*
 * Device sessions (CAN-5183, contract section 8.3), after the Ledger's writer
 * session. A device registers once per launch with its installation
 * generation and a per-launch nonce. The same nonce replays its session; a
 * higher generation, or a new nonce for the same generation, mints a new
 * session and supersedes the last, so a second app instance on the same data
 * directory stops writing. A lower generation is refused. Writes name their
 * session, and a superseded session is told it is stale. An account syncs
 * from at most `devicesPerAccount` devices: its registrations take one
 * account lock, so the device count and the insert agree, and a device
 * already registered always re-registers (CAN-5184).
 */

/** Superseded sessions a device remembers; older ones read as unknown. */
const SUPERSEDED_SESSIONS_KEPT = 16;

/** Attempts when two first registrations of one device race. */
const REGISTER_ATTEMPTS = 2;

/** How stale `lastSeenAt` may get before a session check refreshes it. */
const LAST_SEEN_REFRESH_MS = 60_000;

export interface RegisterMemorySyncDeviceInput {
  readonly userId: number;
  readonly device: MemoryDeviceRegisterRequest['device'];
  readonly protocolVersion: number;
  /** The label to show: the API key's name when it has one (PR 5). */
  readonly label: string;
  readonly now?: Date;
}

export type RegisterMemorySyncDeviceResult =
  | {
      readonly ok: true;
      readonly deviceSessionId: string;
      /** Whether this registration superseded an earlier session. */
      readonly superseded: boolean;
    }
  | MemorySyncFailure;

interface LockedDevice {
  readonly id: number;
  readonly installation_generation: number;
  readonly session_nonce: string;
  readonly session_id: string;
  readonly superseded_sessions: string[];
}

async function registerInTransaction(
  tx: Prisma.TransactionClient,
  input: RegisterMemorySyncDeviceInput,
  now: Date,
): Promise<RegisterMemorySyncDeviceResult> {
  const { device } = input;
  const nonce = device.sessionNonce.toLowerCase();
  const details = {
    label: input.label,
    platform: device.platform,
    appVersion: device.appVersion,
    protocolVersion: input.protocolVersion,
    lastSeenAt: now,
  };
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`memory-sync:devices:${input.userId}`}, 0))`;
  const locked = await tx.$queryRaw<LockedDevice[]>(Prisma.sql`
    SELECT "id", "installation_generation", "session_nonce"::text,
           "session_id"::text, "superseded_sessions"
    FROM "memory_sync_devices"
    WHERE "user_id" = ${input.userId} AND "device_id" = ${device.deviceId}::uuid
    FOR UPDATE
  `);
  const existing = locked.at(0);
  if (existing === undefined) {
    const devices = await tx.memorySyncDevice.count({
      where: { userId: input.userId },
    });
    if (devices >= MEMORY_SYNC_QUOTAS.devicesPerAccount) {
      return memorySyncFailure('memory_quota_exceeded');
    }
    const created = await tx.memorySyncDevice.create({
      data: {
        userId: input.userId,
        deviceId: device.deviceId,
        installationGeneration: device.installationGeneration,
        sessionId: randomUUID(),
        sessionNonce: nonce,
        ...details,
      },
      select: { sessionId: true },
    });
    return { ok: true, deviceSessionId: created.sessionId, superseded: false };
  }
  if (device.installationGeneration < existing.installation_generation) {
    return memorySyncFailure('memory_stale_session');
  }
  if (
    device.installationGeneration === existing.installation_generation &&
    nonce === existing.session_nonce
  ) {
    await tx.memorySyncDevice.update({
      where: { id: existing.id },
      data: details,
    });
    return {
      ok: true,
      deviceSessionId: existing.session_id,
      superseded: false,
    };
  }
  const sessionId = randomUUID();
  await tx.memorySyncDevice.update({
    where: { id: existing.id },
    data: {
      ...details,
      installationGeneration: device.installationGeneration,
      sessionNonce: nonce,
      sessionId,
      supersededSessions: [
        ...existing.superseded_sessions,
        existing.session_id,
      ].slice(-SUPERSEDED_SESSIONS_KEPT),
    },
  });
  return { ok: true, deviceSessionId: sessionId, superseded: true };
}

/** Registers a device launch for the account. */
export async function registerMemorySyncDevice(
  input: RegisterMemorySyncDeviceInput,
): Promise<RegisterMemorySyncDeviceResult> {
  const now = input.now ?? new Date();
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(
        (tx) => registerInTransaction(tx, input, now),
        MEMORY_SCOPE_TRANSACTION,
      );
    } catch (error) {
      // A concurrent first registration created the row: register again.
      if (!isUniqueConstraintError(error) || attempt >= REGISTER_ATTEMPTS) {
        throw error;
      }
    }
  }
}

export interface MemorySyncDeviceSession {
  readonly deviceId: string;
  readonly label: string;
  readonly sessionId: string;
}

export type MemorySyncDeviceSessionResult =
  | { readonly ok: true; readonly session: MemorySyncDeviceSession }
  | MemorySyncFailure;

/**
 * Whether `sessionId` is the account's current session for its device:
 * stale once a newer session superseded it, unregistered when unknown.
 */
export async function resolveMemorySyncDeviceSession(
  tx: Prisma.TransactionClient,
  userId: number,
  sessionId: string,
): Promise<MemorySyncDeviceSessionResult> {
  if (!isMemoryUuid(sessionId)) {
    return memorySyncFailure('memory_device_unregistered');
  }
  const current = await tx.memorySyncDevice.findFirst({
    where: { userId, sessionId },
    select: { deviceId: true, label: true, sessionId: true },
  });
  if (current !== null) return { ok: true, session: current };
  const superseded = await tx.memorySyncDevice.findFirst({
    where: { userId, supersededSessions: { has: sessionId } },
    select: { id: true },
  });
  return memorySyncFailure(
    superseded === null ? 'memory_device_unregistered' : 'memory_stale_session',
  );
}

/** Checks a write's device session and refreshes the device's last seen time. */
export async function checkMemorySyncDeviceSession(input: {
  readonly userId: number;
  readonly sessionId: string;
  readonly now?: Date;
}): Promise<MemorySyncDeviceSessionResult> {
  const now = input.now ?? new Date();
  const result = await resolveMemorySyncDeviceSession(
    prisma,
    input.userId,
    input.sessionId,
  );
  if (result.ok) {
    await prisma.memorySyncDevice.updateMany({
      where: {
        userId: input.userId,
        sessionId: input.sessionId,
        lastSeenAt: { lt: new Date(now.getTime() - LAST_SEEN_REFRESH_MS) },
      },
      data: { lastSeenAt: now },
    });
  }
  return result;
}
