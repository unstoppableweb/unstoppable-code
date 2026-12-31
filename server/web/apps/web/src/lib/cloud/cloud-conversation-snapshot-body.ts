import {
  findCloudChatContainer,
  type CloudChatAccess,
} from '@/lib/cloud/cloud-chat-access';
import { getCloudChatTurnAuthors } from '@/lib/cloud/cloud-chat-turn-authors';
import type { ChatActivityReads } from '@/lib/cloud/cloud-service';
import { loadOwnedConversationSnapshot } from '@/lib/cloud/cloud-conversation-service';
import { isUuid } from '@/lib/uuid';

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
