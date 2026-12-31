import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import type { ChatRouteSharedChat } from '@/lib/chat-route';
import {
  resolveCloudChatAccess,
  type CloudChatAccess,
} from '@/lib/cloud/cloud-chat-access';
import { prisma } from '@/lib/prisma';
import { getRecipientCloudChatSummary } from '@/lib/shared-containers/container-service';
import { isUuid } from '@/lib/uuid';

export type CloudChatRouteResolution =
  | {
      readonly kind: 'chat';
      readonly chatId: string;
      readonly sharedChat?: ChatRouteSharedChat;
    }
  | { readonly kind: 'archived'; readonly workspaceExternalId: string | null }
  | { readonly kind: 'unavailable' };

const UNAVAILABLE: CloudChatRouteResolution = { kind: 'unavailable' };

export async function resolveCloudChatRoute(
  user: Pick<CurrentAccountUser, 'id' | 'isAnonymous'>,
  chatExternalId: string,
): Promise<CloudChatRouteResolution> {
  if (!isUuid(chatExternalId)) return UNAVAILABLE;

  const access = await resolveCloudChatAccess(user, chatExternalId);
  if (access) {
    const sharedChat = await routeSharedChat(access);
    return {
      kind: 'chat',
      chatId: access.chat.chatId,
      ...(sharedChat === null ? {} : { sharedChat }),
    };
  }

  if (user.isAnonymous) return UNAVAILABLE;

  const retained = await prisma.cloudChat.findUnique({
    where: { externalId: chatExternalId },
    select: {
      archivedAt: true,
      purgedAt: true,
      provisioningState: true,
      workspace: {
        select: {
          externalId: true,
          archivedAt: true,
          purgedAt: true,
          account: { select: { userId: true } },
        },
      },
    },
  });
  if (
    !retained ||
    retained.workspace.account.userId !== user.id ||
    retained.purgedAt != null ||
    retained.workspace.purgedAt != null ||
    retained.provisioningState !== 'READY'
  ) {
    return UNAVAILABLE;
  }
  if (retained.workspace.archivedAt !== null) {
    return { kind: 'archived', workspaceExternalId: null };
  }
  if (retained.archivedAt !== null) {
    return {
      kind: 'archived',
      workspaceExternalId: retained.workspace.externalId,
    };
  }
  return UNAVAILABLE;
}

async function routeSharedChat({
  chat,
  actor,
}: CloudChatAccess): Promise<ChatRouteSharedChat | null> {
  if (actor.isOwner) return null;
  const container = await getRecipientCloudChatSummary(
    actor.containerId,
    actor.capabilities,
    actor.organizationExternalId,
  );
  return container === null
    ? null
    : { container, coreAgentSessionId: chat.coreAgentSessionId };
}
