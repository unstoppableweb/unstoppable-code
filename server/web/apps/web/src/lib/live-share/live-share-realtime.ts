import 'server-only';
import { randomUUID } from 'node:crypto';
import type { SharedContainerRealtimeSignal } from '@canopy/protocol/realtime';
import { loggerFor } from '@/lib/logger';
import { publishRealtimeEvent } from '@/lib/realtime/publish';

/*
 * The `sharedcontainer.detail` nudge for live share (CAN-10738): after a
 * change to someone's "Shared with you" list commits (a grant added, removed,
 * dismissed or brought back, or its share ended), each affected
 * account's desktops are told to read the list again, over the
 * shared-with-me stream. The signal names the share, which its holder
 * already knows, and nothing else; it never reaches the owner. Publishing is
 * best effort and never fails the change; desktops also poll.
 */

const log = loggerFor('live-share-realtime');

export async function nudgeLiveShareSharedWithMe(
  recipientUserIds: Iterable<number>,
  shareId: string,
): Promise<void> {
  const occurredAt = new Date();
  const payload: SharedContainerRealtimeSignal = {
    containerId: shareId,
    revision: occurredAt.getTime(),
  };
  // Side by side, so a share with many people doesn't hold up the owner's
  // request; each failure is logged on its own.
  const results = await Promise.allSettled(
    [...new Set(recipientUserIds)].map((ownerUserId) =>
      publishRealtimeEvent(
        { kind: 'owner', ownerType: 'USER', ownerUserId },
        {
          type: 'sharedcontainer.detail',
          eventId: `sharedcontainer.detail:live-share:${shareId}:${randomUUID()}`,
          occurredAt,
          payload,
        },
      ),
    ),
  );
  for (const result of results) {
    if (result.status !== 'rejected') continue;
    const reason: unknown = result.reason;
    log.warn('Live share list nudge failed', {
      errorName: reason instanceof Error ? reason.name : typeof reason,
    });
  }
}
