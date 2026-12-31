import 'server-only';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import {
  CHANNEL_LINK_EVALUATION_SELECT,
  flagUserOf,
} from '@/lib/messaging-channels/core/link-evaluation';

export interface LinearActorLink {
  readonly userId: number;
  readonly flagUser: BrowserFeatureFlagUser & {
    readonly isAnonymous: boolean;
  };
}

export interface LinearActorLinkStore {
  activeLinks(
    organizationId: string,
    linearUserId: string,
  ): Promise<readonly LinearActorLink[]>;
}

export async function resolveLinearActorLink(
  store: LinearActorLinkStore,
  organizationId: string,
  linearUserId: string,
): Promise<LinearActorLink | null> {
  const links = await store.activeLinks(organizationId, linearUserId);
  return links.length === 1 ? (links[0] ?? null) : null;
}

export const PRISMA_LINEAR_ACTOR_LINK_STORE: LinearActorLinkStore = {
  activeLinks: async (organizationId, linearUserId) => {
    const { prisma } = await import('@/lib/prisma');
    const rows = await prisma.channelAccountLink.findMany({
      where: {
        channel: 'linear',
        realm: organizationId,
        externalUserId: linearUserId,
        unlinkedAt: null,
      },
      select: { userId: true, user: CHANNEL_LINK_EVALUATION_SELECT.user },
      take: 2,
    });
    return rows.map((row) => ({
      userId: row.userId,
      flagUser: flagUserOf(row.user),
    }));
  },
};
