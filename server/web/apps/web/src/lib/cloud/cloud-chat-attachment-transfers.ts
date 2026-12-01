import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import type { CoreAttachmentRef } from '@/lib/agentic-core/types';

export interface CloudChatAttachmentTransferScope {
  readonly chatExternalId: string;
  readonly sourceSessionId: string;
  readonly sourceAttachmentId: string;
  readonly targetSessionId: string;
}

export interface CloudChatAttachmentTransferRecord {
  readonly sourceRef: unknown;
  readonly targetRef: unknown;
}

export async function findCloudChatAttachmentTransfer(
  scope: CloudChatAttachmentTransferScope,
): Promise<CloudChatAttachmentTransferRecord | null> {
  return prisma.cloudChatAttachmentTransfer.findFirst({
    where: {
      chat: { externalId: scope.chatExternalId },
      sourceSessionId: scope.sourceSessionId,
      sourceAttachmentId: scope.sourceAttachmentId,
      targetSessionId: scope.targetSessionId,
    },
    select: { sourceRef: true, targetRef: true },
  });
}

/** Both racing copies return the same immutable winner, including after restart. */
export async function saveCloudChatAttachmentTransfer(
  input: CloudChatAttachmentTransferScope & {
    readonly sourceRef: CoreAttachmentRef;
    readonly targetRef: CoreAttachmentRef;
  },
): Promise<CloudChatAttachmentTransferRecord> {
  const chat = await prisma.cloudChat.findUniqueOrThrow({
    where: { externalId: input.chatExternalId },
    select: { id: true },
  });
  const key = {
    chatId: chat.id,
    sourceSessionId: input.sourceSessionId,
    sourceAttachmentId: input.sourceAttachmentId,
    targetSessionId: input.targetSessionId,
  };
  try {
    return await prisma.cloudChatAttachmentTransfer.upsert({
      where: { chatId_sourceSessionId_sourceAttachmentId_targetSessionId: key },
      create: {
        ...key,
        sourceRef: { ...input.sourceRef },
        targetRef: { ...input.targetRef },
      },
      update: {},
      select: { sourceRef: true, targetRef: true },
    });
  } catch (error) {
    // Prisma may emulate an empty-update upsert with find/create. A concurrent
    // unique winner is still authoritative; never overwrite its refs.
    if (
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== 'P2002'
    )
      throw error;
    return prisma.cloudChatAttachmentTransfer.findUniqueOrThrow({
      where: { chatId_sourceSessionId_sourceAttachmentId_targetSessionId: key },
      select: { sourceRef: true, targetRef: true },
    });
  }
}
