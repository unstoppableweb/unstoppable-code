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
import { liveGrantStands } from './live-share-service';

const log = loggerFor('live-share/relay');

/**
 * The grant a viewer's live-share relay token is minted for, or null when it
 * doesn't stand (CAN-10166): it must be the caller's own grant on a live
 * share, the owner active, an outside grant still allowed, and live share on
 * for the owner (D27; the viewer's own flag never matters). The host account
 * and device come from the share row, never from the request.
 *
 * Revocation ordering: `readMintTime` runs first, and the grant is rechecked
 * last with a single-statement FOR SHARE read, which waits behind an
 * in-flight delete of the row and then finds it gone. A delete that starts
 * after that read stamps its revocation with `clock_timestamp()` later than
 * the mint time read before it, so the relay's `mintedAt <= revokedAt` check
 * refuses the token. Taking the mint time here, rather than trusting the
 * caller to have read it first, keeps that order fixed.
 *
 * Returns the mint time's own refusals (`null` for a revoked key, `'busy'`)
 * unchanged.
 */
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
    select: {
      id: true,
      externalId: true,
      audience: true,
      recipientUserId: true,
      createdAt: true,
      container: {
        select: {
          id: true,
          externalId: true,
          containerType: true,
          title: true,
          organizationId: true,
          ownerUserId: true,
          hostDeviceId: true,
          hostEntryId: true,
          hostWorkspaceId: true,
          createdAt: true,
        },
      },
    },
  });
  const hostDeviceId = grant?.container.hostDeviceId ?? null;
  if (
    !grant ||
    hostDeviceId === null ||
    grant.container.ownerUserId === viewerUserId
  )
    return null;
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

/**
 * One page of revoked grants the relay pulls, in id order after `after`:
 * every row within the same 24 h retention as device revocations, so a
 * relay that missed pulls still closes a revoked viewer's sockets.
 *
 * Each cycle's first page first rechecks the shares whose workspace binding
 * changed (CAN-10177), so a share that no longer stands has its grants
 * listed on this same pull and its viewers' sockets close within one pull
 * interval. A recheck never fails the pull, and the rechecks stop within
 * their budget (CAN-10197), well inside the relay's page timeout, so a slow
 * one can't cost the relay the revocations it would read here.
 */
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
    // Once per relay cycle, after the read, so expiry never delays delivery.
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
