import 'server-only';
import { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import type { OwnedChat } from '@/lib/cloud/cloud-service';
import type { FollowedChat } from '@/lib/web-core/chat-feed';

export const sessionStatusEventSchema = z.object({
  version: z.literal(1),
  eventId: z.string().min(1).max(512),
  type: z.literal('session.status_changed'),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  contextAccountId: z.string().min(1).max(256),
  agentSessionId: z.string().min(1).max(256),
  sequence: z
    .string()
    .regex(/^\d{1,20}$/)
    .optional(),
  status: z.string().min(1).max(64).optional(),
  runningTurnId: z.string().min(1).max(256).nullable().optional(),
});

export type SessionStatusEvent = z.infer<typeof sessionStatusEventSchema>;

export type SessionStatusEventOutcome = 'folded' | 'ignored';

export type SessionStatusEventReason =
  | 'chat_folded'
  | 'no_live_chat'
  | 'chat_unavailable'
  | 'session_replaced'
  | 'chat_not_followed'
  | 'apply_failed';

export type SessionStatusEventLogLine = {
  readonly eventId: string;
  readonly agentSessionId: string;
  readonly contextAccountId: string;
  readonly status: string | null;
  readonly outcome: SessionStatusEventOutcome | 'failed';
  readonly reason: SessionStatusEventReason;
};

export function sessionStatusEventLogLine(
  event: SessionStatusEvent,
  outcome: SessionStatusEventLogLine['outcome'],
  reason: SessionStatusEventReason,
): SessionStatusEventLogLine {
  return {
    eventId: event.eventId,
    agentSessionId: event.agentSessionId,
    contextAccountId: event.contextAccountId,
    status: event.status ?? null,
    outcome,
    reason,
  };
}

const SESSION_STATUS_EVENT_LOG = 'agentic_core_session_status_event';
const log = loggerFor('web-core');

export interface SessionStatusChat {
  readonly chatId: string;
  readonly taskId: string;
  readonly ownerUserId: number;
}

export interface SessionStatusEventDeps {
  findChat(event: SessionStatusEvent): Promise<SessionStatusChat | null>;
  ownedChat(userId: number, chatId: string): Promise<OwnedChat | null>;
  followed(taskId: string): Promise<readonly FollowedChat[]>;
  fold(followed: FollowedChat, chat: OwnedChat): Promise<void>;
  turnEnded(chatId: string): void;
  sandboxSignal(chat: OwnedChat): void;
}

export async function foldCloudChatFromCore(
  followed: FollowedChat,
  chat: OwnedChat,
): Promise<void> {
  if (chat.protocolVersion !== 2 || !chat.coreAgentSessionId) return;
  const [
    feed,
    conversations,
    { CoreApiError, getCoreFacade },
    { isCloudAgentTasksEnabledForChat },
  ] = await Promise.all([
    import('@/lib/web-core/chat-feed'),
    import('@/lib/cloud/cloud-conversation-service'),
    import('@/lib/agentic-core/core-facade'),
    import('@/lib/feature-flags/cloud-agent-tasks'),
  ]);
  const agentTasks = await isCloudAgentTasksEnabledForChat(chat);
  await feed.foldChat(followed, {
    sessionId: chat.coreAgentSessionId,
    start: async () =>
      (
        await conversations.loadOwnedConversationSnapshot(chat, {
          limit: 1,
          activity: false,
        })
      ).snapshot.eventAfter,
    page: (after) =>
      getCoreFacade().listSessionEvents(
        chat.accountId,
        chat.coreAgentSessionId,
        { after, limit: feed.FOLD_PAGE, agentTasks },
      ),
    questions: async (sessionId) =>
      (
        await getCoreFacade()
          .listAgentSessionInteractions(chat.accountId, sessionId)
          .catch((error: unknown) => {
            if (error instanceof CoreApiError && error.status === 404)
              return [];
            throw error;
          })
      ).flatMap((each) =>
        each.type === 'USER_INPUT' || each.type === 'SECRET_REQUEST'
          ? [each.id]
          : [],
      ),
  });
}

const DEFAULT_DEPS: SessionStatusEventDeps = {
  async findChat(event) {
    const { prisma } = await import('@/lib/prisma');
    const chat = await prisma.cloudChat.findFirst({
      where: {
        coreAgentSessionId: event.agentSessionId,
        provisioningState: 'READY',
        archivedAt: null,
        purgedAt: null,
        workspace: {
          archivedAt: null,
          account: { coreContextAccountId: event.contextAccountId },
        },
      },
      select: {
        externalId: true,
        taskChatExternalId: true,
        workspace: { select: { account: { select: { userId: true } } } },
      },
    });
    return chat === null
      ? null
      : {
          chatId: chat.externalId,
          taskId: chat.taskChatExternalId ?? chat.externalId,
          ownerUserId: chat.workspace.account.userId,
        };
  },
  ownedChat: async (userId, chatId) =>
    (await import('@/lib/cloud/cloud-service')).getOwnedChat(userId, chatId),
  followed: async (taskId) =>
    (await import('@/lib/web-core/chat-feed')).followed(taskId),
  fold: foldCloudChatFromCore,
  turnEnded(chatId) {
    void import('@/lib/cloud/cloud-turn-end-effects')
      .then(({ runChatTurnEndEffects }) =>
        runChatTurnEndEffects(chatId, { source: 'status' }),
      )
      .catch(() => {});
  },
  sandboxSignal(chat) {
    void import('@/lib/web-core/chat-sandbox-state')
      .then(({ chatSandboxTarget, refreshChatSandboxFromCore }) => {
        const target = chatSandboxTarget(chat);
        return target === null ? null : refreshChatSandboxFromCore(target);
      })
      .catch(() => {});
  },
};

interface SessionStatusEventResult {
  readonly outcome: SessionStatusEventOutcome;
  readonly reason: SessionStatusEventReason;
}

async function applySessionStatusEvent(
  event: SessionStatusEvent,
  deps: SessionStatusEventDeps,
): Promise<SessionStatusEventResult> {
  const ignored = (
    reason: SessionStatusEventReason,
  ): SessionStatusEventResult => ({ outcome: 'ignored', reason });
  const found = await deps.findChat(event);
  if (found === null) return ignored('no_live_chat');
  const chat = await deps.ownedChat(found.ownerUserId, found.chatId);
  if (chat === null) return ignored('chat_unavailable');
  if (chat.coreAgentSessionId !== event.agentSessionId)
    return ignored('session_replaced');
  deps.sandboxSignal(chat);
  if (event.runningTurnId == null) deps.turnEnded(found.chatId);
  const followed = (await deps.followed(found.taskId)).find(
    (each) => each.chatId === found.chatId,
  );
  if (followed === undefined) return ignored('chat_not_followed');
  await deps.fold(followed, chat);
  return { outcome: 'folded', reason: 'chat_folded' };
}

export async function handleSessionStatusEvent(
  event: SessionStatusEvent,
  deps: SessionStatusEventDeps = DEFAULT_DEPS,
): Promise<SessionStatusEventOutcome> {
  let result: SessionStatusEventResult;
  try {
    result = await applySessionStatusEvent(event, deps);
  } catch (error) {
    log.warn(
      SESSION_STATUS_EVENT_LOG,
      sessionStatusEventLogLine(event, 'failed', 'apply_failed'),
    );
    throw error;
  }
  log.info(
    SESSION_STATUS_EVENT_LOG,
    sessionStatusEventLogLine(event, result.outcome, result.reason),
  );
  return result.outcome;
}
