import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import type { ChatRouteSharedChat } from '@/lib/chat-route';
import {
  resolveCloudChatAccess,
  type CloudChatAccess,
} from '@/lib/cloud/cloud-chat-access';
import { prisma } from '@/lib/prisma';
import { getRecipientCloudChatSummary } from '@/lib/shared-containers/container-service';
import { isUuid } from '@/lib/uuid';

/**
 * What `/chat/<chatId>` should show the signed-in user (REG-3030).
 *
 * - `chat`: the user may open it, as its owner or through a teammate share.
 *   A share also carries `sharedChat`, what the page needs to list the chat
 *   without its own shared-chat discovery, which fails softly.
 * - `archived`: the user's own chat, or a chat in the user's own project, sits
 *   in Archived and deleted. It is not openable as a live chat, so the page
 *   sends the owner to the archived view that can restore it: the project's
 *   own list, or the global list when the whole project is archived.
 * - `unavailable`: anything else. Unknown, malformed, permanently deleted,
 *   never provisioned, and someone else's chat all answer the same way, so a
 *   URL never reveals whether another account's chat exists.
 */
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

  // Guests have no Archived and deleted view (`/chat/archived` 404s for them),
  // so there is nowhere better to send one.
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
  // Live, owned, and READY, yet `resolveCloudChatAccess` refused it. Nothing
  // in the archived view would show it either.
  return UNAVAILABLE;
}

/**
 * The share behind a recipient's access, in the shape their own listing
 * reports it. `null` for the owner, whose chats the page always lists, and
 * for a share that is gone again, which leaves the page to its discovery.
 */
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
