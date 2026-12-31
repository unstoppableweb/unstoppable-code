import type { CuratedPluginEventRequest } from '@canopy/protocol/plugin-catalog';
import { prisma } from '@/lib/prisma';
import { getRecommendationProfile } from '@/lib/account/onboarding-profile-service';
import { isRecommendedForRoles } from '@/lib/curated-plugins/recommendation';
import { curatedPluginCatalogWhere } from '@/lib/curated-plugins/catalog-service';

export interface RecordCuratedPluginEventInput {
  event: CuratedPluginEventRequest;
  userId: number;
  brandKey: string;
}

export type RecordCuratedPluginEventResult =
  | { status: 'recorded' }
  | { status: 'duplicate' };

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
