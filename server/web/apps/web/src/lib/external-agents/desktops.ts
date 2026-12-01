import 'server-only';
import type { ExternalAgentDesktopList } from '@canopy/protocol/external-agents';
import { prisma } from '@/lib/prisma';
import { readComputerPresence } from '@/lib/mcp-server/remotes/direct/presence';
import {
  ensureIdentityHostCode,
  safeBoundedText,
} from '@/lib/mcp-server/remotes/registry';
import type { ListExternalAgentDesktops } from '@/lib/mcp-server/remotes/types';

const DESKTOP_LIST_LIMIT = 100;

/**
 * The computers connected for agents, for the External agents desktop
 * selector: hosted pairings not pending removal, online only from fresh relay
 * presence (CAN-5986: Portal sessions no longer list desktops).
 */
export const listExternalAgentDesktops: ListExternalAgentDesktops = async (
  userId,
) => {
  const [identities, peers] = await Promise.all([
    prisma.agentRemoteIdentity.findMany({
      where: {
        userId,
        relayDeviceId: { not: null },
        hostedPairedAt: { not: null },
        hostedRemovalRequestedAt: null,
        hostedHostPublicKey: { not: null },
      },
      select: {
        id: true,
        externalId: true,
        stableDeviceIdentity: true,
        hostCode: true,
        relayDeviceId: true,
        hostedDeviceName: true,
      },
      orderBy: { id: 'asc' },
      take: DESKTOP_LIST_LIMIT,
    }),
    readComputerPresence(userId),
  ]);
  const now = new Date().toISOString();
  const desktops: ExternalAgentDesktopList['desktops'][number][] = [];
  for (const identity of identities) {
    const coded = await ensureIdentityHostCode(prisma, identity);
    const peer = peers.find(
      (candidate) => candidate.deviceId === identity.relayDeviceId,
    );
    desktops.push({
      remoteId: coded.externalId,
      hostCode: coded.hostCode,
      name:
        safeBoundedText(peer?.name ?? identity.hostedDeviceName ?? '', 120) ||
        'Desktop',
      hostname: null,
      connection: peer === undefined ? 'inactive' : 'active',
      lastSeenAt: peer === undefined ? null : now,
    });
  }
  return { desktops };
};
