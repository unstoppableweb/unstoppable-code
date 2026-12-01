import type { CuratedPluginEventRequest } from '@canopy/protocol/plugin-catalog';
import { prisma } from '@/lib/prisma';
import { getRecommendationProfile } from '@/lib/account/onboarding-profile-service';
import { isRecommendedForRoles } from '@/lib/curated-plugins/recommendation';
import { curatedPluginCatalogWhere } from '@/lib/curated-plugins/catalog-service';

/**
 * Write layer for curated plugin install events.
 *
 * Exists because a curated content fetch cannot stand in for intent: desktop
 * sync materializes every added/changed catalog entry on every client, so
 * request counts measure synchronization, not what a user chose. Only an
 * explicit install reaches here.
 *
 * The client supplies just the plugin key, event type, instant, and an
 * idempotency key. Everything attributable is resolved here from the
 * authenticated session and the catalog, so a client cannot misreport who
 * installed what, or which targeting produced the install.
 */

export interface RecordCuratedPluginEventInput {
  event: CuratedPluginEventRequest;
  /** Authenticated user id. Never taken from the request body. */
  userId: number;
  /**
   * Brand key resolved from the route namespace (`WebBrandRuntime.id`, which
   * maps to `Brand.key`), never taken from the body. Resolved to the numeric
   * FK here so callers keep using the same brand identity the catalog reads
   * use.
   */
  brandKey: string;
}

export type RecordCuratedPluginEventResult =
  | { status: 'recorded' }
  /** A replay of an already-recorded `clientEventId`. Not an error. */
  | { status: 'duplicate' };

/**
 * Records one curated plugin install.
 *
 * `profileRole`, `recommendationScope`, and the resulting `wasRecommended`
 * decision are snapshotted at write time rather than resolved by join at read
 * time. The inputs are mutable — a user can change role, and an admin can
 * retarget a plugin (targeting is deliberately excluded from `contentHash` so
 * retargeting stays cheap) — so a later join would silently rewrite the
 * history of why an install happened.
 *
 * An unknown `curatedPluginKey` is still recorded, with a null
 * `curatedPluginId`. The key is the durable identifier, and dropping events for
 * catalog rows that were removed or renamed would quietly bias the counts.
 */
export async function recordCuratedPluginEvent({
  event,
  userId,
  brandKey,
}: RecordCuratedPluginEventInput): Promise<RecordCuratedPluginEventResult> {
  const [plugin, profile, brand] = await Promise.all([
    prisma.curatedPlugin.findFirst({
      where: {
        ...curatedPluginCatalogWhere(brandKey),
        key: event.curatedPluginKey,
      },
      select: { id: true, recommendationScope: true, roles: true },
    }),
    getRecommendationProfile(userId),
    prisma.brand.findUnique({ where: { key: brandKey }, select: { id: true } }),
  ]);

  // `createMany` with `skipDuplicates` collapses a retried post onto the
  // existing row via the `client_event_id` unique index, without the caller
  // having to distinguish a replay from a race with itself.
  const created = await prisma.curatedPluginEvent.createMany({
    data: [
      {
        clientEventId: event.clientEventId,
        occurredAt: new Date(event.occurredAt),
        eventType: event.eventType,
        curatedPluginKey: event.curatedPluginKey,
        curatedPluginId: plugin?.id ?? null,
        actorUserId: userId,
        brandId: brand?.id ?? null,
        profileRole: profile.profileRole,
        recommendationScope: plugin?.recommendationScope ?? null,
        wasRecommended: plugin
          ? isRecommendedForRoles(
              plugin.recommendationScope,
              plugin.roles,
              profile.profileRoles,
            )
          : false,
      },
    ],
    skipDuplicates: true,
  });

  return created.count === 0 ? { status: 'duplicate' } : { status: 'recorded' };
}
