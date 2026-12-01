import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import {
  CLOUD_OWNER_ACCOUNT_INCLUDE,
  cloudOwnerIdentity,
  getOwnedChat,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { prisma } from '@/lib/prisma';
import {
  isContainerStillAuthorized,
  resolveContainerAccess,
} from '@/lib/shared-containers/container-auth';
import { CONTAINER_INCLUDE } from '@/lib/shared-containers/container-relations';
import { SharedResourceAuthError } from '@/lib/shared-resources/shared-resource-auth';
import { isUuid } from '@/lib/uuid';
import type { SharedContainerCapability } from '@canopy/protocol/shared-containers';
import { cloudChatOwnerUserWhere } from '@/lib/shared-containers/cloud-chat-eligibility';
import { isCloudChatSharingEnabledForUserId } from '@/lib/feature-flags/cloud-chat-sharing';
import { isCloudAgentTasksEnabledForChat } from '@/lib/feature-flags/cloud-agent-tasks';

export type CloudChatActorAccess =
  | {
      userId: number;
      isOwner: true;
      capabilities: readonly SharedContainerCapability[];
    }
  | {
      userId: number;
      isOwner: false;
      capabilities: readonly SharedContainerCapability[];
      containerId: number;
      organizationId: number;
      containerExternalId: string;
      organizationExternalId: string;
    };

export interface CloudChatAccess {
  chat: OwnedChat;
  actor: CloudChatActorAccess;
}

export async function findCloudChatContainer(chatExternalId: string): Promise<{
  id: number;
  organizationId: number;
  createdAt: Date;
} | null> {
  if (!isUuid(chatExternalId)) return null;
  const container = await prisma.sharedContainer.findFirst({
    where: {
      containerType: 'CLOUD_CHAT',
      cloudChat: { externalId: chatExternalId },
    },
    select: { id: true, organizationId: true, createdAt: true },
  });
  return container?.organizationId == null
    ? null
    : {
        id: container.id,
        organizationId: container.organizationId,
        createdAt: container.createdAt,
      };
}

/**
 * Which of `ownerUserIds` have background tasks on for their cloud chats,
 * evaluated for each owner as `resolveCloudChatAccess` does. A shared-chat
 * listing uses it to show those chats as view-only (REG-3074 C2), so the
 * listing and the chat agree.
 */
export async function cloudChatOwnersWithAgentTasks(
  ownerUserIds: readonly number[],
): Promise<ReadonlySet<number>> {
  const userIds = [...new Set(ownerUserIds)];
  if (userIds.length === 0) return new Set();
  const accounts = await prisma.cloudAccount.findMany({
    where: { userId: { in: userIds } },
    include: CLOUD_OWNER_ACCOUNT_INCLUDE,
  });
  const enabled = await Promise.all(
    accounts.map(async (account) =>
      (await isCloudAgentTasksEnabledForChat(cloudOwnerIdentity(account)))
        ? [account.userId]
        : [],
    ),
  );
  return new Set(enabled.flat());
}

export async function resolveCloudChatAccess(
  user: Pick<CurrentAccountUser, 'id' | 'isAnonymous'>,
  chatExternalId: string,
): Promise<CloudChatAccess | null> {
  if (!isUuid(chatExternalId)) return null;

  const ownedChat = await getOwnedChat(user.id, chatExternalId);
  if (ownedChat) {
    // Existing owners keep the pre-sharing getOwnedChat contract, including
    // browser guests and v1 chats. Eligibility applies only to sharing.
    return {
      chat: ownedChat,
      actor: {
        userId: user.id,
        isOwner: true,
        capabilities: ['VIEW', 'PROMPT'],
      },
    };
  }

  if (user.isAnonymous) return null;

  const container = await prisma.sharedContainer.findFirst({
    where: {
      containerType: 'CLOUD_CHAT',
      cloudChat: { externalId: chatExternalId },
      ownerMembership: {
        is: {
          // This relation itself is the live organization-membership anchor.
          user: cloudChatOwnerUserWhere(),
        },
      },
    },
    include: CONTAINER_INCLUDE,
  });
  if (
    !container ||
    container.organizationId === null ||
    container.ownerMembership === null
  )
    return null;

  try {
    const access = await resolveContainerAccess(
      user,
      container.externalId,
      container.organizationId,
    );
    if (access.isOwner) return null;
    const organizationExternalId =
      container.ownerMembership.organization.externalId;
    if (
      !(await isContainerStillAuthorized(
        user.id,
        organizationExternalId,
        container.externalId,
      ))
    ) {
      return null;
    }
    const chat = await getOwnedChat(container.ownerUserId, chatExternalId);
    if (!chat || chat.protocolVersion !== 2 || chat.ownerIsGuest) return null;
    let capabilities = access.capabilities;
    if (!(await isCloudChatSharingEnabledForUserId(user.id))) {
      capabilities = ['VIEW'];
    }
    if (
      capabilities.includes('PROMPT') &&
      (await isCloudAgentTasksEnabledForChat(chat))
    ) {
      // REG-3074 C2: every chat in the owner's VM runs as one UID, and
      // background tasks keep its processes alive for hours with the owner
      // away. A recipient's turns would run there too, so only the owner may
      // run turns while tasks are on (until per-user VMs).
      capabilities = ['VIEW'];
    }
    return {
      chat,
      actor: {
        userId: user.id,
        isOwner: false,
        capabilities,
        containerId: container.id,
        organizationId: container.organizationId,
        containerExternalId: container.externalId,
        organizationExternalId,
      },
    };
  } catch (error) {
    if (error instanceof SharedResourceAuthError) return null;
    throw error;
  }
}
