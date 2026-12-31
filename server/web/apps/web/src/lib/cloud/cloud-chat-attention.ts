import { z } from 'zod';
import type { CloudAttentionRealtimeSignal } from '@canopy/protocol/realtime';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { publishRealtimeEvent } from '@/lib/realtime/publish';
import type { Prisma } from '../../../generated/client';

const logger = loggerFor('cloud/chat-attention');

const INTERACTION_STATUSES = [
  'PENDING',
  'SUBMITTED',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
] as const;

export const interactionEventSchema = z.object({
  version: z.literal(1),
  eventId: z.string().min(1).max(512),
  type: z.enum(['interaction.requested', 'interaction.resolved']),
  occurredAt: z.iso.datetime({ offset: true }),
  contextAccountId: z.string().min(1).max(256),
  agentSessionId: z.string().min(1).max(256),
  interactionId: z.string().min(1).max(256),
  interactionType: z.enum(['USER_INPUT', 'APPROVAL_REQUEST', 'SECRET_REQUEST']),
  status: z.enum(INTERACTION_STATUSES),
  toolName: z.string().max(512).nullable(),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
});

export type InteractionEvent = z.infer<typeof interactionEventSchema>;

export type InteractionEventOutcome = 'published' | 'duplicate' | 'ignored';

export async function recordCloudChatTurnSender(
  chatExternalId: string,
  userId: number,
  acceptedAt: Date,
): Promise<void> {
  try {
    await prisma.cloudChat.updateMany({
      where: {
        externalId: chatExternalId,
        OR: [{ lastTurnSentAt: null }, { lastTurnSentAt: { lte: acceptedAt } }],
      },
      data: { lastTurnSenderUserId: userId, lastTurnSentAt: acceptedAt },
    });
  } catch (error) {
    logger.warn('Failed to record the cloud chat turn sender', {
      chatExternalId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

interface AttentionChat {
  readonly externalId: string;
  readonly workspaceExternalId: string;
  readonly ownerUserId: number;
  readonly lastTurnSenderUserId: number | null;
}

async function findAttentionChat(
  event: InteractionEvent,
  db: Pick<Prisma.TransactionClient, 'cloudChat'> = prisma,
): Promise<AttentionChat | null> {
  const chat = await db.cloudChat.findFirst({
    where: {
      coreAgentSessionId: event.agentSessionId,
      archivedAt: null,
      purgedAt: null,
      workspace: {
        archivedAt: null,
        account: { coreContextAccountId: event.contextAccountId },
      },
    },
    select: {
      externalId: true,
      lastTurnSenderUserId: true,
      workspace: {
        select: { externalId: true, account: { select: { userId: true } } },
      },
    },
  });
  return chat === null
    ? null
    : {
        externalId: chat.externalId,
        workspaceExternalId: chat.workspace.externalId,
        ownerUserId: chat.workspace.account.userId,
        lastTurnSenderUserId: chat.lastTurnSenderUserId,
      };
}

async function canAnswer(
  userId: number,
  chatExternalId: string,
  kind: CloudAttentionRealtimeSignal['kind'],
): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, isAnonymous: true },
  });
  if (user === null) return false;
  if (kind === 'approval' && user.isAnonymous) return false;
  const access = await resolveCloudChatAccess(user, chatExternalId);
  return access?.actor.capabilities.includes('PROMPT') ?? false;
}

async function requestRecipient(
  chat: AttentionChat,
  kind: CloudAttentionRealtimeSignal['kind'],
): Promise<number | null> {
  const candidates = new Set([chat.lastTurnSenderUserId, chat.ownerUserId]);
  for (const userId of candidates) {
    if (userId !== null && (await canAnswer(userId, chat.externalId, kind)))
      return userId;
  }
  return null;
}

function attentionEventId(
  interactionId: string,
  state: CloudAttentionRealtimeSignal['state'],
): string {
  return `cloud.attention:${interactionId}:${state}`;
}

function requestedTarget(row: {
  readonly ownerUserId: number | null;
  readonly payload: unknown;
}): { recipient: number; workspaceId: string; chatId: string } | null {
  const { ownerUserId, payload } = row;
  if (ownerUserId === null || typeof payload !== 'object' || payload === null)
    return null;
  const workspaceId = 'workspaceId' in payload ? payload.workspaceId : null;
  const chatId = 'chatId' in payload ? payload.chatId : null;
  return typeof workspaceId === 'string' && typeof chatId === 'string'
    ? { recipient: ownerUserId, workspaceId, chatId }
    : null;
}

function lockInteraction(
  tx: Prisma.TransactionClient,
  interactionId: string,
): Promise<number> {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`cloud.attention:${interactionId}`}, 0))`;
}

export async function handleInteractionEvent(
  event: InteractionEvent,
  now: Date = new Date(),
): Promise<InteractionEventOutcome> {
  const kind =
    event.interactionType === 'APPROVAL_REQUEST' ? 'approval' : 'question';
  const publish = async (
    tx: Prisma.TransactionClient,
    target: { recipient: number; workspaceId: string; chatId: string },
    state: CloudAttentionRealtimeSignal['state'],
  ): Promise<InteractionEventOutcome> => {
    const payload: CloudAttentionRealtimeSignal = {
      workspaceId: target.workspaceId,
      chatId: target.chatId,
      interactionId: event.interactionId,
      kind,
      state,
      expiresAt: state === 'requested' ? event.expiresAt : null,
    };
    const result = await publishRealtimeEvent(
      { kind: 'owner', ownerType: 'USER', ownerUserId: target.recipient },
      {
        type: 'cloud.attention',
        eventId: attentionEventId(event.interactionId, state),
        occurredAt: new Date(event.occurredAt),
        payload,
      },
      tx,
    );
    return result.published ? 'published' : 'duplicate';
  };

  if (event.type === 'interaction.resolved') {
    return prisma.$transaction(async (tx) => {
      await lockInteraction(tx, event.interactionId);
      const requested = await tx.realtimeEvent.findUnique({
        where: { eventId: attentionEventId(event.interactionId, 'requested') },
        select: { ownerUserId: true, payload: true },
      });
      const raised = requested === null ? null : requestedTarget(requested);
      if (raised !== null) return publish(tx, raised, 'resolved');
      const chat = await findAttentionChat(event, tx);
      if (chat === null) return 'ignored';
      return publish(
        tx,
        {
          recipient: chat.ownerUserId,
          workspaceId: chat.workspaceExternalId,
          chatId: chat.externalId,
        },
        'resolved',
      );
    });
  }

  if (event.expiresAt !== null && Date.parse(event.expiresAt) <= now.getTime())
    return 'ignored';
  const chat = await findAttentionChat(event);
  if (chat === null) return 'ignored';
  const recipient = await requestRecipient(chat, kind);
  if (recipient === null) return 'ignored';
  return prisma.$transaction(async (tx) => {
    await lockInteraction(tx, event.interactionId);
    const settled = await tx.realtimeEvent.count({
      where: { eventId: attentionEventId(event.interactionId, 'resolved') },
    });
    if (settled > 0) return 'ignored';
    return publish(
      tx,
      {
        recipient,
        workspaceId: chat.workspaceExternalId,
        chatId: chat.externalId,
      },
      'requested',
    );
  });
}
