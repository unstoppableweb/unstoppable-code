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
