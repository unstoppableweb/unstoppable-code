import {
  findCloudChatContainer,
  type CloudChatAccess,
} from '@/lib/cloud/cloud-chat-access';
import { getCloudChatTurnAuthors } from '@/lib/cloud/cloud-chat-turn-authors';
import type { ChatActivityReads } from '@/lib/cloud/cloud-service';
import { loadOwnedConversationSnapshot } from '@/lib/cloud/cloud-conversation-service';
import { isUuid } from '@/lib/uuid';

/**
 * A v2 chat's conversation snapshot as `GET /api/cloud/chats/:chatId/conversation`
 * answers its first page, and as the web core's revision 3
 * `core.chat.snapshot.get` carries it (CAN-6863). One assembly, so both reads
 * have the same page size and fields. `snapshot` is the Core snapshot the body
 * spreads, for a caller that reads more from the same load.
 */
export async function loadConversationSnapshotBody(
  access: CloudChatAccess,
  options: {
    readonly limit?: number;
    readonly activityReads?: ChatActivityReads;
  } = {},
): Promise<{
  readonly snapshot: Awaited<
    ReturnType<typeof loadOwnedConversationSnapshot>
  >['snapshot'];
  readonly body: Record<string, unknown>;
}> {
  const chatId = access.chat.chatId;
  // The tool activity of exactly the sessions the snapshot's rows come from
  // (a rebuilt chat's chain, REG-3022 C3).
  const {
    snapshot: conversation,
    toolActivity,
    taskErrors,
    keptSettingsWarnings,
  } = await loadOwnedConversationSnapshot(access.chat, options);
  const container = await findCloudChatContainer(chatId);
  return {
    snapshot: conversation,
    body: {
      ...conversation,
      toolActivity,
      ...(taskErrors?.length ? { taskErrors } : {}),
      ...(keptSettingsWarnings?.length ? { keptSettingsWarnings } : {}),
      turnAuthors: await getCloudChatTurnAuthors(
        chatId,
        conversation.turns.map((turn) => turn.clientRequestId).filter(isUuid),
      ),
      actor: {
        isOwner: access.actor.isOwner,
        capabilities: access.actor.capabilities,
      },
      sharedSince: container?.createdAt.toISOString() ?? null,
    },
  };
}
