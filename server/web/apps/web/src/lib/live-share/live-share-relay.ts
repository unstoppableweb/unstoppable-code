import 'server-only';
import {
  DEVICE_RELAY_REVOCATIONS_PAGE_SIZE,
  type DeviceRelayLiveShareGrant,
  type DeviceRelayLiveShareRevocationsResponse,
} from '@canopy/protocol/device-relay';
import {
  DEVICE_RELAY_REVOCATION_RETENTION_MS,
  readDatabaseTimeMs,
} from '@/lib/device-relay/revocations';
import { isLiveShareEnabledForOwner } from '@/lib/feature-flags/live-share';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { LIVE_SHARE_CONTAINER_TYPES } from './container-types';
import { processLiveShareBindingRechecks } from './live-share-binding-rechecks';
import { LIVE_GRANT_SELECT, liveGrantStands } from './live-share-service';

const log = loggerFor('live-share/relay');

export async function liveShareGrantForMint<Refusal>(
  viewerUserId: number,
  grantId: string,
  readMintTime: () => Promise<number | Refusal>,
): Promise<
  | { readonly liveShare: DeviceRelayLiveShareGrant; readonly now: number }
  | { readonly refused: Refusal }
  | null
> {
  const now = await readMintTime();
  if (typeof now !== 'number') return { refused: now };
  const grant = await prisma.sharedContainerGrant.findFirst({
    where: {
      externalId: grantId,
      recipientUserId: viewerUserId,
      container: { containerType: { in: [...LIVE_SHARE_CONTAINER_TYPES] } },
    },
    select: { ...LIVE_GRANT_SELECT, acceptedAt: true },
  });
  const hostDeviceId = grant?.container.hostDeviceId ?? null;
  if (
    !grant ||
    hostDeviceId === null ||
    grant.container.ownerUserId === viewerUserId
  )
    return null;
  if (grant.viaAudience && grant.acceptedAt === null) return null;
  if (!(await liveGrantStands(grant))) return null;
  const owner = await prisma.user.findUnique({
    where: { id: grant.container.ownerUserId },
    select: { externalId: true, email: true, name: true, role: true },
  });
  if (!owner) return null;
  if (
    !(await isLiveShareEnabledForOwner({
      externalId: owner.externalId,
      email: owner.email,
      name: owner.name,
      role: owner.role,
    }))
  ) {
    return null;
  }
  const locked = await prisma.$queryRaw<{ id: number }[]>`
    SELECT "id" FROM "shared_container_grants"
    WHERE "id" = ${grant.id}
    FOR SHARE`;
  if (locked.length !== 1) {
    log.info('Live share grant removed during mint');
    return null;
  }
  return {
    liveShare: {
      grantId: grant.externalId,
      hostUserId: owner.externalId,
      hostDeviceId,
    },
    now,
  };
}

export async function pullLiveShareGrantRevocations(
  after: number,
): Promise<DeviceRelayLiveShareRevocationsResponse> {
  if (after === 0) await processLiveShareBindingRechecks();
  const now = await readDatabaseTimeMs();
  const cutoff = new Date(now - DEVICE_RELAY_REVOCATION_RETENTION_MS);
  const rows = await prisma.liveShareGrantRevocation.findMany({
    where: { id: { gt: after }, revokedAt: { gte: cutoff } },
    orderBy: { id: 'asc' },
    take: DEVICE_RELAY_REVOCATIONS_PAGE_SIZE,
    select: { id: true, grantExternalId: true, revokedAt: true },
  });
  if (after === 0) {
    void prisma.liveShareGrantRevocation
      .deleteMany({ where: { revokedAt: { lt: cutoff } } })
      .catch((error: unknown) => {
        log.warn('Live share revocation cleanup failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
      });
  }
  const last = rows.at(-1);
  return {
    revocations: rows.map((row) => ({
      grantId: row.grantExternalId,
      revokedAt: row.revokedAt.getTime(),
    })),
    nextAfter:
      rows.length === DEVICE_RELAY_REVOCATIONS_PAGE_SIZE && last
        ? last.id
        : null,
  };
}
