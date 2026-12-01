// ---------------------------------------------------------------------------
// Agentic Core session status events (CAN-6076, REG-3138).
//
// Core POSTs `session.status_changed` whenever a conversation-v2 session's
// status or one of its turns changes. The event is only a signal: this folds
// the chat's Core events into the cloud chat feed, as a `core.chat.events`
// stream would, so the commit's NOTIFY wakes every stream following the task,
// including the desktop sidebar's `core.chat.task.events`. Nothing the event
// says is trusted or stored. The fold moves only from the chat's watermark,
// so a duplicate or older delivery finds nothing new and commits nothing.
//
// SERVER-ONLY.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import type { OwnedChat } from '@/lib/cloud/cloud-service';
import type { FollowedChat } from '@/lib/web-core/chat-feed';

/**
 * Core's `session.status_changed` v1 body. Only what names the chat is
 * required: the status fields are informational, and Core drops an event
 * this route refuses, so a field the fold never reads must not refuse it.
 * Unknown fields are ignored.
 */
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

/** `folded` read the chat's Core events; `ignored` names no live chat. */
export type SessionStatusEventOutcome = 'folded' | 'ignored';

/** Why an event was folded, ignored or failed: a fixed code, never free text. */
export type SessionStatusEventReason =
  | 'chat_folded'
  | 'no_live_chat'
  | 'chat_unavailable'
  | 'session_replaced'
  | 'chat_not_followed'
  | 'apply_failed';

/**
 * The one line logged per event (CAN-6178). These fields only: no chat
 * title, content, email or key ever reaches it.
 */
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

/** A live cloud chat of the Core session, with its owner and task. */
export interface SessionStatusChat {
  readonly chatId: string;
  /** The task's root chat id: the chat itself, or its task chat. */
  readonly taskId: string;
  readonly ownerUserId: number;
}

export interface SessionStatusEventDeps {
  findChat(event: SessionStatusEvent): Promise<SessionStatusChat | null>;
  ownedChat(userId: number, chatId: string): Promise<OwnedChat | null>;
  followed(taskId: string): Promise<readonly FollowedChat[]>;
  fold(followed: FollowedChat, chat: OwnedChat): Promise<void>;
  /** Starts the chat's turn-end effects; never awaited, never throws. */
  turnEnded(chatId: string): void;
  /**
   * Reads the chat's sandbox record again (CAN-6766): a turn that started or
   * ended can move it. Never awaited, never throws.
   */
  sandboxSignal(chat: OwnedChat): void;
}

/**
 * Folds one cloud chat's Core events after its watermark into its task's
 * feed. Shared by the `core.chat.events` stream and the status events.
 */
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
  // As the snapshot that serves these ids reads them.
  const agentTasks = await isCloudAgentTasksEnabledForChat(chat);
  await feed.foldChat(followed, {
    sessionId: chat.coreAgentSessionId,
    start: async () =>
      (await conversations.loadOwnedConversationSnapshot(chat, { limit: 1 }))
        .snapshot.eventAfter,
    page: (after) =>
      getCoreFacade().listSessionEvents(
        chat.accountId,
        chat.coreAgentSessionId,
        { after, limit: feed.FOLD_PAGE, agentTasks },
      ),
    // shortcut: lists the session's questions in every state; a chat holds
    // few. Upgrade if Core pages interactions.
    questions: async (sessionId) =>
      (
        await getCoreFacade()
          .listAgentSessionInteractions(chat.accountId, sessionId)
          // A replaced session Core no longer has asks nothing.
          .catch((error: unknown) => {
            if (error instanceof CoreApiError && error.status === 404)
              return [];
            throw error;
          })
      ).flatMap((each) =>
        // Secret requests ride the questions, as one holding the form.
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
  // A background chat no browser follows still gets its turn-end effects
  // (CAN-6105). The event's turn field is only a hint to skip a running turn:
  // the effects ask Core themselves before running.
  if (event.runningTurnId == null) deps.turnEnded(found.chatId);
  const followed = (await deps.followed(found.taskId)).find(
    (each) => each.chatId === found.chatId,
  );
  if (followed === undefined) return ignored('chat_not_followed');
  await deps.fold(followed, chat);
  return { outcome: 'folded', reason: 'chat_folded' };
}

/**
 * Applies one status event: folds the chat it names, if it is a live v2
 * cloud chat of that Core account. Core failures throw, so Core retries.
 * Logs one line per event (`sessionStatusEventLogLine`).
 */
export async function handleSessionStatusEvent(
  event: SessionStatusEvent,
  deps: SessionStatusEventDeps = DEFAULT_DEPS,
): Promise<SessionStatusEventOutcome> {
  let result: SessionStatusEventResult;
  try {
    result = await applySessionStatusEvent(event, deps);
  } catch (error) {
    // The error itself is not logged: it may carry Core or store detail.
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
