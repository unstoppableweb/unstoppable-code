import 'server-only';
import { isDeviceId } from '@canopy/protocol/device-relay';
import { prisma } from '@/lib/prisma';
import { ensureRemoteIdentityForDevice } from '../registry';

const STABLE_DEVICE_IDENTITY_MAX = 128;

export interface HostedPairingLink {
  remoteId: string;
  stableDeviceIdentity: string;
  relayDeviceId: string;
  hostedPairedAt: Date;
  /** Removal asked for and not yet confirmed by the desktop. */
  removalPending: boolean;
  /** Last name the relay reported for the computer, if any. */
  deviceName: string | null;
  /** The computer's key, pinned when it approved hosted agents. */
  hostPublicKey: string | null;
}

const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const DEVICE_NAME_MAX = 120;

function boundedName(name: string | undefined): string | null {
  const trimmed = name
    ?.replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, DEVICE_NAME_MAX);
  return trimmed ? trimmed : null;
}

function assertStableDeviceIdentity(value: string): void {
  if (value.trim().length === 0 || value.length > STABLE_DEVICE_IDENTITY_MAX)
    throw new Error('Hosted pairing device identity is invalid.');
}

/**
 * Records a desktop the hosted root just paired with. Keyed by the account and
 * the desktop's stable install identity, so existing remote IDs, host codes and
 * connection policies carry over. Safe to retry after the desktop paired but
 * this write failed. A relay device can link to only one of the account's
 * identities; a reinstall that changed install identity moves the link.
 */
export async function linkHostedPairing(
  userId: number,
  input: {
    stableDeviceIdentity: string;
    relayDeviceId: string;
    hostPublicKey: string;
    deviceName?: string;
  },
): Promise<HostedPairingLink> {
  assertStableDeviceIdentity(input.stableDeviceIdentity);
  if (!isDeviceId(input.relayDeviceId))
    throw new Error('Hosted pairing device ID is invalid.');
  if (!PUBLIC_KEY_PATTERN.test(input.hostPublicKey))
    throw new Error('Hosted pairing host key is invalid.');
  const identity = await ensureRemoteIdentityForDevice(
    userId,
    input.stableDeviceIdentity,
  );
  const linked = await prisma.$transaction(async (tx) => {
    await tx.agentRemoteIdentity.updateMany({
      where: {
        userId,
        relayDeviceId: input.relayDeviceId,
        id: { not: identity.id },
      },
      data: {
        relayDeviceId: null,
        hostedPairedAt: null,
        hostedRemovalRequestedAt: null,
        hostedDeviceName: null,
        hostedHostPublicKey: null,
      },
    });
    return tx.agentRemoteIdentity.update({
      where: { id: identity.id, userId },
      data: {
        relayDeviceId: input.relayDeviceId,
        hostedPairedAt: new Date(),
        hostedRemovalRequestedAt: null,
        hostedDeviceName: boundedName(input.deviceName),
        hostedHostPublicKey: input.hostPublicKey,
      },
      select: {
        externalId: true,
        stableDeviceIdentity: true,
        relayDeviceId: true,
        hostedPairedAt: true,
        hostedDeviceName: true,
        hostedHostPublicKey: true,
      },
    });
  });
  if (linked.relayDeviceId === null || linked.hostedPairedAt === null)
    throw new Error('Hosted pairing was not recorded.');
  return {
    remoteId: linked.externalId,
    stableDeviceIdentity: linked.stableDeviceIdentity,
    relayDeviceId: linked.relayDeviceId,
    hostedPairedAt: linked.hostedPairedAt,
    removalPending: false,
    deviceName: linked.hostedDeviceName,
    hostPublicKey: linked.hostedHostPublicKey,
  };
}

/**
 * Persisted linkage, with pending removals excluded. Linkage alone is not
 * evidence that the desktop still authorizes the root: the desktop decides at
 * every handshake, and this only says whether we may try.
 */
export async function isHostedPairingLinked(
  userId: number,
  relayDeviceId: string,
): Promise<boolean> {
  if (!isDeviceId(relayDeviceId)) return false;
  const count = await prisma.agentRemoteIdentity.count({
    where: {
      userId,
      relayDeviceId,
      hostedPairedAt: { not: null },
      hostedRemovalRequestedAt: null,
    },
  });
  return count > 0;
}

export async function listHostedPairingLinks(
  userId: number,
): Promise<readonly HostedPairingLink[]> {
  const rows = await prisma.agentRemoteIdentity.findMany({
    where: { userId, relayDeviceId: { not: null } },
    select: {
      externalId: true,
      stableDeviceIdentity: true,
      relayDeviceId: true,
      hostedPairedAt: true,
      hostedRemovalRequestedAt: true,
      hostedDeviceName: true,
      hostedHostPublicKey: true,
    },
    orderBy: { id: 'asc' },
  });
  return rows.flatMap((row) =>
    row.relayDeviceId === null || row.hostedPairedAt === null
      ? []
      : [
          {
            remoteId: row.externalId,
            stableDeviceIdentity: row.stableDeviceIdentity,
            relayDeviceId: row.relayDeviceId,
            hostedPairedAt: row.hostedPairedAt,
            removalPending: row.hostedRemovalRequestedAt !== null,
            deviceName: row.hostedDeviceName,
            hostPublicKey: row.hostedHostPublicKey,
          },
        ],
  );
}

/**
 * Stops new admissions at once. The link stays, marked pending, until the
 * desktop confirms it revoked the root, so the UI never claims a revocation
 * that has not happened. Returns the relay device, or null when not linked.
 */
export async function requestHostedPairingRemoval(
  userId: number,
  remoteId: string,
): Promise<string | null> {
  const row = await prisma.agentRemoteIdentity.findFirst({
    where: { userId, externalId: remoteId, relayDeviceId: { not: null } },
    select: { id: true, relayDeviceId: true },
  });
  if (row === null || row.relayDeviceId === null) return null;
  await prisma.agentRemoteIdentity.updateMany({
    where: { id: row.id, userId, hostedRemovalRequestedAt: null },
    data: { hostedRemovalRequestedAt: new Date() },
  });
  return row.relayDeviceId;
}

/** Remembers the name fresh presence reports, for when it goes offline. */
export async function rememberHostedDeviceName(
  userId: number,
  relayDeviceId: string,
  deviceName: string,
): Promise<void> {
  const name = boundedName(deviceName);
  if (!name) return;
  await prisma.agentRemoteIdentity.updateMany({
    where: { userId, relayDeviceId, NOT: { hostedDeviceName: name } },
    data: { hostedDeviceName: name },
  });
}

/**
 * The desktop confirmed it no longer pins the root. Clears only a link still
 * marked for removal: pairing the computer again while the revoke ran clears
 * the mark, and that new link must survive the old removal.
 */
export async function completeHostedPairingRemoval(
  userId: number,
  relayDeviceId: string,
): Promise<void> {
  await prisma.agentRemoteIdentity.updateMany({
    where: { userId, relayDeviceId, hostedRemovalRequestedAt: { not: null } },
    data: {
      relayDeviceId: null,
      hostedPairedAt: null,
      hostedRemovalRequestedAt: null,
      hostedDeviceName: null,
      hostedHostPublicKey: null,
    },
  });
}
