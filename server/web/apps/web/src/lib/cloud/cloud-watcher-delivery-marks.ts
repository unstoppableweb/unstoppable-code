import type { ChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell';
import { watcherDeliveryRequestId } from '@/lib/agent-actions/cloud-watchers/delivery-request-id';
import { prisma } from '@/lib/prisma';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

const DEFAULT_WATCHER_KIND = 'Watcher';

export async function cloudWatcherDeliveryMarks(
  chat: { readonly chatId: string; readonly userId: number },
  clientRequestIds: readonly string[],
): Promise<ReadonlyMap<string, ChatWatcherFiredInfo>> {
  const requested = new Set(
    clientRequestIds.filter(isUuid).map(canonicalizeUuid),
  );
  if (requested.size === 0) return new Map();
  const watchers = await prisma.cloudAgentWatcher.findMany({
    where: {
      destinationChatExternalId: chat.chatId,
      ownerUserId: chat.userId,
      OR: [
        { firedAt: { not: null } },
        { armGeneration: { gt: 0 } },
        { deliveryCount: { gt: 0 } },
      ],
    },
    select: {
      externalId: true,
      armGeneration: true,
      deliveryCount: true,
      firedAt: true,
      label: true,
    },
  });
  const marks = new Map<string, ChatWatcherFiredInfo>();
  for (const watcher of watchers) {
    const lastFiredArm =
      watcher.firedAt === null && watcher.deliveryCount === 0
        ? watcher.armGeneration - 1
        : watcher.armGeneration;
    for (let arm = 0; arm <= lastFiredArm; arm += 1) {
      for (let count = 0; count <= watcher.deliveryCount; count += 1) {
        const id = watcherDeliveryRequestId(watcher.externalId, arm, count);
        if (requested.has(id)) {
          marks.set(id, { kind: watcher.label ?? DEFAULT_WATCHER_KIND });
        }
      }
    }
  }
  if (marks.size === 0) return marks;
  const others = await prisma.sharedContainerTurnAttribution.findMany({
    where: {
      clientRequestId: { in: [...marks.keys()] },
      actorUserId: { not: chat.userId },
      container: {
        containerType: 'CLOUD_CHAT',
        cloudChat: { externalId: chat.chatId },
      },
    },
    select: { clientRequestId: true },
  });
  for (const row of others) marks.delete(row.clientRequestId);
  return marks;
}
