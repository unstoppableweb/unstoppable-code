import type { ChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell';
import { watcherDeliveryRequestId } from '@/lib/agent-actions/cloud-watchers/delivery-request-id';
import { prisma } from '@/lib/prisma';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

const DEFAULT_WATCHER_KIND = 'Watcher';

/**
 * The watcher marks of a chat's user messages that are fired-watcher
 * deliveries, by client request id. Core's v1 message reads omit the hidden
 * event item a protocol-2 transcript reads the mark from, so a delivery is
 * recognized by its request id instead: the id of an arm of one of the chat's
 * own watchers, which Canopy derives from the watcher's internal id (and,
 * for a notification that left it armed, how many it delivered before). A
 * message another participant of a shared chat posted under that id is never
 * one, since only the owner's turns deliver watchers.
 */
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
    // The count never resets, so every arm's notifications fall under it.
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
