// ---------------------------------------------------------------------------
// What a cloud run's project and chat host steps act on in production
// (CAN-6857): the web projects port (CAN-6086) as the run's person, their
// cloud chats' conversation turns in Core, and the run's waits
// (`WebCoreCloudRunHostWait`). The steps themselves are
// `cloud-run-chat-host-actions.ts`.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  WorkerPipelineHostResultSchema,
  type WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import type { OwnedChat } from '@/lib/cloud/cloud-service';
import { getDefaultBrand } from '@/lib/brand';
import { finalTextOfConversationMessage } from '@/lib/cloud/conversation-content';
import type {
  ConversationHistoryPage,
  ConversationSnapshot,
  ConversationTurn,
} from '@/lib/cloud/conversation-v2-wire';
import { prisma } from '@/lib/prisma';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import type {
  CloudHostChatAddress,
  CloudHostProjectAnswer,
  CloudHostReplyRead,
  CloudHostTurn,
  CloudHostTurnRead,
  CloudHostTurnSelector,
  CloudHostWait,
  CloudRunChatHostPorts,
} from './cloud-run-chat-host-actions';
import type { CloudHostPerson } from './cloud-run-host-actions';
import {
  PRISMA_CLOUD_RUN_HOST_PORTS,
  cloudHostAccount,
} from './cloud-run-host-ports';

/** Turns one history page reads. */
const HISTORY_PAGE_LIMIT = 100;
/**
 * History pages one turn read walks at most, beyond the snapshot. The
 * pages are the chat's chained history, so a turn of a session the chat
 * was continued from (recovery, compaction) is found as history.
 */
const HISTORY_PAGES_MAX = 20;

/**
 * The person's chat, when it is in that project and task (its root chat's
 * id, as the cloud names a task), read as the chat's own routes read it.
 */
async function ownedChat(
  person: CloudHostPerson,
  chat: CloudHostChatAddress,
): Promise<OwnedChat | null> {
  if (!isUuid(chat.projectId) || !isUuid(chat.taskId) || !isUuid(chat.chatId))
    return null;
  // Loaded on use, as the projects port is: the chat service reaches auth.
  const { getOwnedChat } = await import('@/lib/cloud/cloud-service');
  const owned = await getOwnedChat(
    person.userId,
    canonicalizeUuid(chat.chatId),
  );
  if (owned === null) return null;
  if (
    owned.workspaceId !== canonicalizeUuid(chat.projectId) ||
    owned.taskId !== canonicalizeUuid(chat.taskId)
  )
    return null;
  return owned;
}

function isSnapshot(
  value: ConversationSnapshot | ConversationHistoryPage,
): value is ConversationSnapshot {
  return !('@type' in value);
}

const TURN_STATUSES: Readonly<
  Record<ConversationTurn['status'], CloudHostTurn['status']>
> = {
  QUEUED: 'queued',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  INTERRUPTED: 'interrupted',
};

/** When an ended turn ended, from Core's `completedAt`; null otherwise. */
function endedAtOf(turn: ConversationTurn): number | null {
  if (turn.status === 'QUEUED' || turn.status === 'RUNNING') return null;
  const at =
    turn.completedAt === null || turn.completedAt === undefined
      ? Number.NaN
      : Date.parse(turn.completedAt);
  return Number.isFinite(at) ? at : null;
}

function hostTurn(turn: ConversationTurn): CloudHostTurn {
  return {
    turnId: turn.turnId,
    userMessageId: turn.userMessageId,
    status: TURN_STATUSES[turn.status],
    started:
      (turn.startedAt !== null && turn.startedAt !== undefined) ||
      turn.status === 'RUNNING' ||
      turn.status === 'COMPLETED' ||
      turn.status === 'FAILED' ||
      turn.status === 'INTERRUPTED',
    endedAt: endedAtOf(turn),
  };
}

type Page = Pick<ConversationSnapshot, 'turns' | 'messages'>;

/**
 * The chat's conversation pages, newest first: the snapshot, which always
 * holds every queued or running turn, then up to a few history pages, where
 * an ended turn that paged out is found. Pages are read through the chat's
 * chained history (`loadOwnedConversation`), so they reach the sessions the
 * chat was continued from, each row marked with its `historySegment`.
 */
async function* conversationPages(chat: OwnedChat): AsyncGenerator<Page> {
  const { loadOwnedConversation, CloudConversationCursorError } =
    await import('@/lib/cloud/cloud-conversation-service');
  const first = await loadOwnedConversation(chat, {
    limit: HISTORY_PAGE_LIMIT,
  });
  yield first;
  let cursor = first.hasMoreHistory ? first.historyCursor : null;
  const seen = new Set<string>();
  for (let pages = 0; pages < HISTORY_PAGES_MAX; pages += 1) {
    if (cursor === null || seen.has(cursor)) return;
    seen.add(cursor);
    let page: ConversationSnapshot | ConversationHistoryPage;
    try {
      page = await loadOwnedConversation(chat, {
        cursor,
        limit: HISTORY_PAGE_LIMIT,
      });
    } catch (error) {
      // An expired cursor ends the walk; the next read starts over.
      if (
        (error instanceof CoreApiError && error.status === 400) ||
        error instanceof CloudConversationCursorError
      )
        return;
      throw error;
    }
    if (isSnapshot(page)) return;
    yield page;
    cursor = page.hasMoreHistory ? page.historyCursor : null;
  }
}

/** Whether `a` comes after `b`: by session first, as queue orders restart. */
function laterTurn(a: ConversationTurn, b: ConversationTurn): boolean {
  const segment = (a.historySegment ?? 0) - (b.historySegment ?? 0);
  if (segment !== 0) return segment > 0;
  return BigInt(a.queueOrder) > BigInt(b.queueOrder);
}

function newest(turns: readonly ConversationTurn[]): ConversationTurn | null {
  let latest: ConversationTurn | null = null;
  for (const turn of turns)
    if (latest === null || laterTurn(turn, latest)) latest = turn;
  return latest;
}

/** The turn a selector finds, and the page it was found on. */
async function findTurn(
  chat: OwnedChat,
  selector: CloudHostTurnSelector,
): Promise<
  | {
      readonly kind: 'found';
      readonly turn: ConversationTurn;
      readonly page: Page;
    }
  | { readonly kind: 'none' | 'pending' }
> {
  for await (const page of conversationPages(chat)) {
    if (selector.kind === 'current') {
      // The snapshot alone decides: it holds every queued or running turn.
      const running = page.turns.find((turn) => turn.status === 'RUNNING');
      if (running !== undefined) return { kind: 'found', turn: running, page };
      if (page.turns.some((turn) => turn.status === 'QUEUED'))
        return { kind: 'pending' };
      const latest = newest(page.turns);
      return latest === null
        ? { kind: 'none' }
        : { kind: 'found', turn: latest, page };
    }
    const turn = page.turns.find((candidate) =>
      selector.kind === 'turn'
        ? candidate.turnId === selector.turnId
        : candidate.userMessageId === selector.id ||
          candidate.turnId === selector.id,
    );
    if (turn !== undefined) return { kind: 'found', turn, page };
  }
  return { kind: 'none' };
}

const WAIT_SELECT = {
  projectId: true,
  taskId: true,
  chatId: true,
  messageId: true,
  turnId: true,
  replyDeadlineAt: true,
  stepDeadlineAt: true,
  answer: true,
} as const;

function hostWait(row: {
  readonly projectId: string;
  readonly taskId: string;
  readonly chatId: string;
  readonly messageId: string | null;
  readonly turnId: string | null;
  readonly replyDeadlineAt: Date;
  readonly stepDeadlineAt: Date | null;
  readonly answer: unknown;
}): CloudHostWait {
  const answer =
    row.answer === null
      ? null
      : WorkerPipelineHostResultSchema.safeParse(row.answer);
  if (answer !== null && !answer.success)
    throw new Error('A recorded wait answer is unreadable.');
  return {
    chat: { projectId: row.projectId, taskId: row.taskId, chatId: row.chatId },
    messageId: row.messageId,
    turnId: row.turnId,
    replyDeadlineAt: row.replyDeadlineAt.getTime(),
    stepDeadlineAt: row.stepDeadlineAt?.getTime() ?? null,
    answer: answer?.data ?? null,
  };
}

async function readWait(
  executionId: string,
  key: string,
): Promise<CloudHostWait> {
  const row = await prisma.webCoreCloudRunHostWait.findUnique({
    where: {
      operationId_requestKey: { operationId: executionId, requestKey: key },
    },
    select: WAIT_SELECT,
  });
  if (row === null) throw new Error('The wait is gone.');
  return hostWait(row);
}

/** A unique-constraint conflict: another request recorded the row first. */
function isUniqueConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

export const PRISMA_CLOUD_RUN_CHAT_HOST_PORTS: CloudRunChatHostPorts = {
  ...PRISMA_CLOUD_RUN_HOST_PORTS,

  async dispatchProject(person, dispatch): Promise<CloudHostProjectAnswer> {
    // Loaded on use: the projects port reaches the web core's handlers.
    const [{ dispatchWebPipelineProjectAction }, { cloudRunWebCoreSession }] =
      await Promise.all([
        import('@/lib/agent-actions/web-project-port'),
        import('./in-process'),
      ]);
    const session = cloudRunWebCoreSession({
      executionId: dispatch.caller.executionId,
      user: cloudHostAccount(person),
      brandId: getDefaultBrand().id,
    });
    if (session === null)
      return {
        ok: false,
        error: {
          code: 'owner_context_unavailable',
          message: "This pipeline's owner can't be checked right now.",
        },
      };
    const result = await dispatchWebPipelineProjectAction({
      action: dispatch.action,
      caller: dispatch.caller,
      session,
      idempotencyKey: dispatch.idempotencyKey,
      ...(dispatch.plannedTaskId === undefined
        ? {}
        : { plannedTaskId: dispatch.plannedTaskId }),
      ...(dispatch.pipelineName === undefined
        ? {}
        : { pipelineName: dispatch.pipelineName }),
      ...(dispatch.message === undefined ? {} : { message: dispatch.message }),
      ...(dispatch.signal === undefined ? {} : { signal: dispatch.signal }),
      ...(dispatch.unattended === true ? { unattended: true } : {}),
    });
    const parsed: unknown = JSON.parse(result.text);
    if (typeof parsed !== 'object' || parsed === null)
      throw new Error('The projects port answered an unreadable result.');
    if (Reflect.get(parsed, 'ok') === true)
      return { ok: true, result: Reflect.get(parsed, 'result') };
    const error: unknown = Reflect.get(parsed, 'error');
    const code: unknown =
      typeof error === 'object' && error !== null
        ? Reflect.get(error, 'code')
        : undefined;
    const message: unknown =
      typeof error === 'object' && error !== null
        ? Reflect.get(error, 'message')
        : undefined;
    if (typeof code !== 'string' || typeof message !== 'string')
      throw new Error('The projects port answered an unreadable refusal.');
    return { ok: false, error: { code, message } };
  },

  async emptyTaskChat(person, projectId, taskId) {
    if (!isUuid(projectId) || !isUuid(taskId)) return null;
    const task = canonicalizeUuid(taskId);
    const chats = await prisma.cloudChat.findMany({
      where: {
        OR: [{ externalId: task }, { taskChatExternalId: task }],
        archivedAt: null,
        purgedAt: null,
        provisioningState: 'READY',
        // Nothing was ever sent to it, not even an opening prompt.
        lastTurnSentAt: null,
        workspace: {
          externalId: canonicalizeUuid(projectId),
          account: { userId: person.userId },
        },
      },
      select: { externalId: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 10,
    });
    // The task's root (its founding chat) first.
    return (
      chats.find((chat) => chat.externalId === task)?.externalId ??
      chats[0]?.externalId ??
      null
    );
  },

  async turn(person, address, selector): Promise<CloudHostTurnRead> {
    const chat = await ownedChat(person, address);
    if (chat === null) return { kind: 'missing' };
    if (chat.protocolVersion !== 2) return { kind: 'unsupported' };
    const found = await findTurn(chat, selector);
    return found.kind === 'found'
      ? { kind: 'turn', turn: hostTurn(found.turn) }
      : found;
  },

  async turnReply(person, address, turnId): Promise<CloudHostReplyRead> {
    const chat = await ownedChat(person, address);
    if (chat === null) return { kind: 'missing' };
    if (chat.protocolVersion !== 2) return { kind: 'missing' };
    const found = await findTurn(chat, { kind: 'turn', turnId });
    if (found.kind !== 'found') return { kind: 'not_settled' };
    const { turn, page } = found;
    if (turn.status === 'QUEUED' || turn.status === 'RUNNING')
      return { kind: 'not_settled' };
    // The turn's final assistant message with text, read from its last
    // text after its tool calls, as desktop's final assistant message.
    const message = [...page.messages]
      .reverse()
      .find(
        (entry) =>
          entry.turnId === turnId &&
          entry.role === 'ASSISTANT' &&
          finalTextOfConversationMessage(entry).trim().length > 0,
      );
    if (message === undefined)
      // Core names the turn's reply before the page carries it: read again.
      return turn.assistantMessageId !== null &&
        !page.messages.some((entry) => entry.id === turn.assistantMessageId)
        ? { kind: 'not_settled' }
        : { kind: 'no_reply' };
    return {
      kind: 'reply',
      messageId: message.id,
      text: finalTextOfConversationMessage(message),
    };
  },

  async openWait(executionId, key, wait) {
    try {
      await prisma.webCoreCloudRunHostWait.create({
        data: {
          operationId: executionId,
          requestKey: key,
          projectId: wait.chat.projectId,
          taskId: wait.chat.taskId,
          chatId: wait.chat.chatId,
          messageId: wait.messageId,
          replyDeadlineAt: new Date(wait.replyDeadlineAt),
          stepDeadlineAt:
            wait.stepDeadlineAt === null ? null : new Date(wait.stepDeadlineAt),
        },
      });
    } catch (error) {
      // A replay: the first request's record stands.
      if (!isUniqueConflict(error)) throw error;
    }
    return readWait(executionId, key);
  },

  async pinWait(executionId, key, turnId) {
    await prisma.webCoreCloudRunHostWait.updateMany({
      where: { operationId: executionId, requestKey: key, turnId: null },
      data: { turnId },
    });
    const wait = await readWait(executionId, key);
    if (wait.turnId === null) throw new Error('The wait lost its turn.');
    return wait.turnId;
  },

  async answerWait(
    executionId,
    key,
    answer,
  ): Promise<WorkerPipelineHostResult> {
    await prisma.webCoreCloudRunHostWait.updateMany({
      where: { operationId: executionId, requestKey: key, answeredAt: null },
      data: { answer, answeredAt: new Date() },
    });
    const wait = await readWait(executionId, key);
    if (wait.answer === null) throw new Error('The wait lost its answer.');
    return wait.answer;
  },
};
