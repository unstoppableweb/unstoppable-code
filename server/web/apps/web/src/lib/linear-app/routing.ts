// ---------------------------------------------------------------------------
// Which account a Linear event is for (CAN-10229, CAN-10220 R5): the one
// account whose active `linear` link is the acting Linear user in that
// workspace. Never the assignee, subscribers, the creator, the delegate or
// anyone named in the text. No link, or more than one, routes nowhere.
// This is the only link read at ingest; delivery re-checks the link.
// ---------------------------------------------------------------------------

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
  /** Up to two active links for the identity. */
  activeLinks(
    organizationId: string,
    linearUserId: string,
  ): Promise<readonly LinearActorLink[]>;
}

/** The acting member's account, or null when not exactly one is linked. */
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
