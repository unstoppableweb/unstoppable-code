// ---------------------------------------------------------------------------
// Cloud chat attention (CAN-5656).
//
// Agentic Core posts each question and tool approval of an agent session as
// it is requested and as it settles (answered, expired, closed or cancelled):
// the `interaction.event` v1 contract in `CAN-5656-plan.md`. This module turns
// those into the `cloud.attention` realtime signal on one user's cloud stream,
// so `/chat` can alert them about a chat that is not on screen and withdraw
// the alert once nobody needs to answer.
//
// The alert goes to the user whose message started the chat's latest turn,
// falling back to the chat's owner, and only while that user may still answer
// in the chat. The realtime rows double as this module's state: the request's
// row names its recipient, so the settle reaches the same user, and a settle's
// row makes a request that arrives after it a no-op.
//
// SERVER-ONLY.
// ---------------------------------------------------------------------------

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

/** Core's `interaction.event` v1 body. Unknown fields are ignored. */
export const interactionEventSchema = z.object({
  version: z.literal(1),
  eventId: z.string().min(1).max(512),
  type: z.enum(['interaction.requested', 'interaction.resolved']),
  occurredAt: z.iso.datetime({ offset: true }),
  contextAccountId: z.string().min(1).max(256),
  agentSessionId: z.string().min(1).max(256),
  interactionId: z.string().min(1).max(256),
  // SECRET_REQUEST: an agent's RequestSecrets, which needs the person as a
  // question does; the alert names no secret.
  interactionType: z.enum(['USER_INPUT', 'APPROVAL_REQUEST', 'SECRET_REQUEST']),
  status: z.enum(INTERACTION_STATUSES),
  toolName: z.string().max(512).nullable(),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
});

export type InteractionEvent = z.infer<typeof interactionEventSchema>;

/**
 * What became of an event: `published` reached a stream, `duplicate` was
 * already there, `ignored` names no chat or nobody who can answer, or is a
 * request that already settled or expired.
 */
export type InteractionEventOutcome = 'published' | 'duplicate' | 'ignored';

/**
 * Remember who sent a chat's latest turn: the turn Core accepted last, by
 * its accept time, so a replay of an older turn never takes it over and a
 * recovered retry of the latest one still records it. Best-effort: a
 * failure only costs the alert its precise recipient, so it never fails
 * the turn.
 *
 * shortcut: one value per chat, so a turn another member queues while a turn
 * runs takes over that turn's alerts; upgrade when Core's interaction event
 * names its originating turn and Canopy keys the sender by turn.
 */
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

/**
 * Whether `userId` may answer this kind of request in the chat today: the
 * interactions route's rule (`PROMPT`, and signed in for an approval).
 */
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

/** The request's recipient and chat, from the row it published. */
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
  // One interaction's request and settle may arrive at once on two pods; the
  // lock orders them, so a request never publishes after its settle.
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`cloud.attention:${interactionId}`}, 0))`;
}

/** Publish one Core interaction event to the user it concerns. */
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
      // A raised alert is withdrawn from whoever got it, even once its chat
      // is archived or gone.
      const requested = await tx.realtimeEvent.findUnique({
        where: { eventId: attentionEventId(event.interactionId, 'requested') },
        select: { ownerUserId: true, payload: true },
      });
      const raised = requested === null ? null : requestedTarget(requested);
      if (raised !== null) return publish(tx, raised, 'resolved');
      // Never raised: the owner's row still marks the interaction settled.
      // On `tx`: a second pool connection inside the lock could wait forever.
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
    // A settle that arrived first leaves its row; the request is then over.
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
