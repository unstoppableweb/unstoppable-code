import 'server-only';
import { randomUUID } from 'node:crypto';
import type { SharedContainerRealtimeSignal } from '@canopy/protocol/realtime';
import { loggerFor } from '@/lib/logger';
import { publishRealtimeEvent } from '@/lib/realtime/publish';

const log = loggerFor('live-share-realtime');

const NUDGE_BATCH = 25;

export async function nudgeLiveShareSharedWithMe(
  recipientUserIds: Iterable<number>,
  shareId: string,
): Promise<void> {
  const occurredAt = new Date();
  const payload: SharedContainerRealtimeSignal = {
    containerId: shareId,
    revision: occurredAt.getTime(),
  };
  const recipients = [...new Set(recipientUserIds)];
  for (let at = 0; at < recipients.length; at += NUDGE_BATCH) {
    const results = await Promise.allSettled(
      recipients.slice(at, at + NUDGE_BATCH).map((ownerUserId) =>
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
}
