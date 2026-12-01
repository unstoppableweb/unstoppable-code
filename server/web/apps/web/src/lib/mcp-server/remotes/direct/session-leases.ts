import 'server-only';
import { isDeviceId } from '@canopy/protocol/device-relay';
import { prisma } from '@/lib/prisma';

export const HOSTED_SESSION_SLOT_LIMIT = 4;
export const HOSTED_SESSION_LEASE_MS = 30_000;
export const HOSTED_SESSION_RENEW_MS = 10_000;
export interface HostedSessionLease {
  userId: number;
  externalId: string;
  expiresAt: Date;
}
export type HostedLeaseAdmission =
  | { ok: true; lease: HostedSessionLease }
  | { ok: false; code: 'hosted_capacity' | 'hosted_pairing_busy' };

/** Account row lock + four unique slots makes admission atomic across pods. */
export async function acquireHostedSessionLease(
  userId: number,
  relayDeviceId: string,
  purpose: 'pair' | 'control',
): Promise<HostedLeaseAdmission> {
  if (!isDeviceId(relayDeviceId))
    throw new Error('Invalid hosted session device.');
  return prisma.$transaction(async (tx) => {
    const users = await tx.$queryRaw<
      Array<{ id: number }>
    >`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    if (users.length !== 1)
      throw new Error('Hosted session account is unavailable.');
    const times = await tx.$queryRaw<
      Array<{ now: Date }>
    >`SELECT clock_timestamp() AS now`;
    const now = times[0]?.now;
    if (!now) throw new Error('Hosted session clock is unavailable.');
    await tx.hostedRemoteSessionLease.deleteMany({
      where: { userId, expiresAt: { lte: now } },
    });
    const live = await tx.hostedRemoteSessionLease.findMany({
      where: { userId },
      select: { slot: true, purpose: true },
    });
    if (purpose === 'pair' && live.some((lease) => lease.purpose === 'pair'))
      return { ok: false, code: 'hosted_pairing_busy' };
    const slot = Array.from(
      { length: HOSTED_SESSION_SLOT_LIMIT },
      (_, index) => index,
    ).find((candidate) => !live.some((lease) => lease.slot === candidate));
    if (slot === undefined) return { ok: false, code: 'hosted_capacity' };
    const lease = await tx.hostedRemoteSessionLease.create({
      data: {
        userId,
        slot,
        purpose,
        relayDeviceId,
        expiresAt: new Date(now.getTime() + HOSTED_SESSION_LEASE_MS),
      },
    });
    return {
      ok: true,
      lease: {
        userId,
        externalId: lease.externalId,
        expiresAt: lease.expiresAt,
      },
    };
  });
}

/** An expired lease cannot be resurrected; the caller must close on false/error. */
export async function renewHostedSessionLease(
  lease: HostedSessionLease,
): Promise<boolean> {
  const count = await prisma.$executeRaw`
    UPDATE hosted_remote_session_leases
    SET expires_at = clock_timestamp() + INTERVAL '1 millisecond' * ${HOSTED_SESSION_LEASE_MS}, updated_at = clock_timestamp()
    WHERE user_id = ${lease.userId} AND external_id = ${lease.externalId}::uuid AND expires_at > clock_timestamp()`;
  return count === 1;
}

export async function releaseHostedSessionLease(
  lease: HostedSessionLease,
): Promise<void> {
  await prisma.hostedRemoteSessionLease.deleteMany({
    where: { userId: lease.userId, externalId: lease.externalId },
  });
}
