// ---------------------------------------------------------------------------
// Cloud chat change feed (CAN-5476).
//
// One revision per task (its root chat), moved by the `cloud_chat_feed_record`
// trigger on every committed change to a chat's tab-visible columns, with one
// batch row naming the chat and the columns. `core.chat.events` replays the
// retained batches; a cursor older than them asks for a snapshot again.
//
// Core conversation changes join as pointers: while a stream follows the
// task, each chat's durable Core events after its watermark fold into one
// `core_events` batch naming the messages they upserted, and the questions
// they raised or settled (`core_interactions`, CAN-5709). No chat content is
// stored; `core.chat.events` reads it from Core when served.
//
// `core.chat.task.events` (CAN-4185) reads the batches of every task a user
// can see by their global id, woken by any task's notification.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../generated/client';
import { listedWorkspaceOwnerWhere } from '@/lib/cloud/cloud-lifecycle-service';
import type { CloudCoreSessionEventPage } from '@/lib/cloud/core-wire';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { chatSandboxStateFromStored } from '@/lib/web-core/chat-sandbox-state';
import {
  ensureRealtimeListener,
  setCloudChatFeedHandler,
} from '@/lib/realtime/pg-listener';
import { isUuid } from '@/lib/uuid';
import type { ChatFeedBatch, ChatFeedChat } from '@/lib/web-core/chat-events';

const log = loggerFor('web-core');

/** Batches older than this, or this many revisions behind, are pruned. */
const CHAT_FEED_RETENTION_MS = 24 * 60 * 60 * 1000;
const CHAT_FEED_RETAINED_REVISIONS = 1000;

/** Deletes up to `limit` expired batches; the next sweep takes the rest. */
export function pruneCloudChatFeed(limit: number): Promise<number> {
  const expiredBefore = new Date(Date.now() - CHAT_FEED_RETENTION_MS);
  return prisma.$executeRaw(Prisma.sql`
    DELETE FROM "cloud_chat_feed_batches" WHERE "id" IN (
      SELECT "batch"."id"
      FROM "cloud_chat_feed_batches" AS "batch"
      JOIN "cloud_chat_feed_scopes" AS "scope" ON "scope"."id" = "batch"."scope_id"
      WHERE "batch"."created_at" < ${expiredBefore}
        OR "batch"."revision" <= "scope"."revision" - ${CHAT_FEED_RETAINED_REVISIONS}
      LIMIT ${limit}
    )
  `);
}

/** The task's revision, 0 before its first change or for no chat id. */
export async function head(task: string): Promise<number> {
  if (!isUuid(task)) return 0;
  const scope = await prisma.cloudChatFeedScope.findFirst({
    where: { cloudChat: { externalId: task } },
    select: { revision: true },
  });
  return Number(scope?.revision ?? 0);
}

export async function batches(
  task: string,
  after: number,
  limit: number,
): Promise<ChatFeedBatch[]> {
  const rows = await prisma.cloudChatFeedBatch.findMany({
    where: {
      scope: { cloudChat: { externalId: task } },
      revision: { gt: after },
    },
    orderBy: { revision: 'asc' },
    take: limit,
    select: {
      revision: true,
      chatExternalId: true,
      changed: true,
      coreMessageIds: true,
      interactionIds: true,
      createdAt: true,
    },
  });
  return rows.map((row) => ({
    revision: Number(row.revision),
    chatId: row.chatExternalId,
    changed: row.changed,
    coreMessageIds: row.coreMessageIds,
    interactionIds: row.interactionIds,
    occurredAt: row.createdAt,
  }));
}

export async function chats(
  ids: readonly string[],
): Promise<Map<string, ChatFeedChat>> {
  const rows = await prisma.cloudChat.findMany({
    where: { externalId: { in: [...new Set(ids)] } },
    select: {
      externalId: true,
      taskChatExternalId: true,
      title: true,
      modelDefinitionId: true,
      createdAt: true,
      provisioningState: true,
      archivedAt: true,
      purgedAt: true,
      sandboxState: true,
    },
  });
  return new Map(
    rows.map((row) => [
      row.externalId,
      {
        title: row.title,
        modelId: row.modelDefinitionId,
        createdAt: row.createdAt,
        live:
          row.provisioningState === 'READY' &&
          row.archivedAt === null &&
          row.purgedAt === null,
        task: row.taskChatExternalId ?? row.externalId,
        sandbox: { state: chatSandboxStateFromStored(row.sandboxState) },
      },
    ]),
  );
}

/** A live chat of the task, and how far its Core events are folded. */
export interface FollowedChat {
  readonly chatId: string;
  readonly watermark: {
    readonly sessionId: string;
    readonly after: string;
  } | null;
}

export async function followed(task: string): Promise<FollowedChat[]> {
  if (!isUuid(task)) return [];
  const rows = await prisma.cloudChat.findMany({
    where: {
      OR: [{ externalId: task }, { taskChatExternalId: task }],
      provisioningState: 'READY',
      archivedAt: null,
      purgedAt: null,
    },
    select: {
      externalId: true,
      chatFeedWatermark: {
        select: { coreSessionId: true, coreEventAfter: true },
      },
    },
  });
  return rows.map((row) => ({
    chatId: row.externalId,
    watermark: row.chatFeedWatermark
      ? {
          sessionId: row.chatFeedWatermark.coreSessionId,
          after: row.chatFeedWatermark.coreEventAfter.toString(),
        }
      : null,
  }));
}

/** One chat's Core session, as the fold reads it. */
export interface CoreEventReader {
  readonly sessionId: string;
  /** Core's durable event position now (a snapshot's `eventAfter`). */
  start(): Promise<string>;
  /** Up to `FOLD_PAGE` durable events after `after`. */
  page(after: string): Promise<CloudCoreSessionEventPage>;
  /** The ids of every question of a Core session of this chat, in any state. */
  questions(sessionId: string): Promise<string[]>;
}

export const FOLD_PAGE = 100;
const FOLD_PAGES = 10;
/**
 * The v2 changes a client's transcript, runtime or agent tasks show: a task
 * can settle with no row of its own (CAN-5976).
 */
const SHOWN = new Set([
  'message.upsert',
  'turn.upsert',
  'session.lifecycle',
  'task.upsert',
]);
const turn = z.object({ userMessageId: z.string().optional() });
/** A row a change or receipt carries: a message, or a turn and its prompt. */
const row = z.object({
  message: z.object({ id: z.string() }).optional(),
  turn: turn.optional(),
});
type Row = z.infer<typeof row>;
const conversationChanged = z.object({
  changes: z.array(row.extend({ type: z.string() })),
  // Receipts carry canonical rows too, sometimes with no change beside them.
  completion: row.optional(),
  command: row.extend({ turns: z.array(turn).optional() }).optional(),
  // Core parks or resumes wake turns, or moves background work, with no
  // change beside them (CAN-6509).
  wakeParked: z.unknown().optional(),
  backgroundWork: z.unknown().optional(),
});
/** A question Core raised (REG-3120 names it), or any interaction it settled. */
const interaction = z.object({
  interactionId: z.string().min(1),
  type: z.string().optional(),
});

/** The question an interaction event names, if any. */
export function questionOf(event: {
  type: string;
  payload: unknown;
}): string[] {
  const parsed = interaction.safeParse(event.payload);
  if (!parsed.success) return [];
  // Approvals arrive as approval.requested and serve their own stream. A
  // secret request rides the questions (as one holding its form), so its
  // settle removes it too.
  const question =
    event.type === 'interaction.requested' ||
    (event.type === 'interaction.resolved' &&
      (parsed.data.type === 'USER_INPUT' ||
        parsed.data.type === 'SECRET_REQUEST'));
  return question ? [parsed.data.interactionId] : [];
}

/**
 * Folds the chat's Core events after its watermark into the task's feed.
 * A chat followed for the first time, or in a new Core session, starts at
 * Core's position with a batch that has clients read its transcript again
 * and names every question of its sessions, old and new: what changed while
 * nobody followed was never recorded, and a snapshot carries no questions.
 */
export async function foldChat(
  chat: FollowedChat,
  core: CoreEventReader,
): Promise<void> {
  if (chat.watermark?.sessionId !== core.sessionId) {
    // Read after the position: a question settled before it is listed
    // settled, and any later change folds in from the events after it.
    const start = await core.start();
    const sessions = [core.sessionId, chat.watermark?.sessionId ?? []].flat();
    const interactionIds = [
      ...new Set(
        (await Promise.all(sessions.map((id) => core.questions(id)))).flat(),
      ),
    ];
    await fold(
      chat.chatId,
      core.sessionId,
      null,
      start,
      [
        'core_events',
        'core_agent_session_id',
        ...(interactionIds.length > 0 ? ['core_interactions'] : []),
      ],
      [],
      interactionIds,
    );
    return;
  }
  let after = chat.watermark.after;
  for (let read = 0; read < FOLD_PAGES; read += 1) {
    const page = await core.page(after);
    if (page.lastSeq === undefined) return;
    const rows = page.events.flatMap((event): Row[] => {
      const parsed =
        event.type === 'conversation.changed'
          ? conversationChanged.safeParse(event.payload)
          : undefined;
      if (!parsed?.success) return [];
      const { changes, completion, command, wakeParked, backgroundWork } =
        parsed.data;
      return [
        ...changes.filter((change) => SHOWN.has(change.type)),
        // A changes [] event that carries wakeParked or backgroundWork folds
        // into core_events, so clients read them again.
        ...(wakeParked !== undefined || backgroundWork !== undefined
          ? [{}]
          : []),
        ...(completion ? [completion] : []),
        ...(command ? [command] : []),
        ...(command?.turns ?? []).map((promoted) => ({ turn: promoted })),
      ];
    });
    // A turn names its prompt: claiming a queued turn shows the prompt the
    // transcript hid while it waited, with no message change of its own.
    const messageIds = [
      ...new Set(
        rows.flatMap((each) =>
          [each.message?.id, each.turn?.userMessageId].flatMap(
            (id) => id ?? [],
          ),
        ),
      ),
    ];
    const interactionIds = [...new Set(page.events.flatMap(questionOf))];
    const changed = [
      ...(rows.length > 0 ? ['core_events'] : []),
      ...(interactionIds.length > 0 ? ['core_interactions'] : []),
    ];
    const moved = await fold(
      chat.chatId,
      core.sessionId,
      after,
      page.lastSeq,
      changed.length > 0 ? changed : null,
      messageIds,
      interactionIds,
    );
    // Another follower folded these events, or Core has no more.
    if (!moved || page.pageSize < FOLD_PAGE) return;
    after = page.lastSeq;
  }
}

/** `cloud_chat_feed_fold`: false when the watermark had already moved. */
async function fold(
  chatId: string,
  sessionId: string,
  from: string | null,
  to: string,
  changed: string[] | null,
  messageIds: string[] = [],
  interactionIds: string[] = [],
): Promise<boolean> {
  const [row] = await prisma.$queryRaw<{ moved: boolean }[]>(Prisma.sql`
    SELECT "cloud_chat_feed_fold"(
      ${chatId}::UUID,
      ${sessionId},
      ${from}::BIGINT,
      ${to}::BIGINT,
      ${changed}::TEXT[],
      ${messageIds}::TEXT[],
      ${interactionIds}::TEXT[]
    ) AS "moved"
  `);
  return row?.moved === true;
}

/** A missed notification (a listener reconnect) costs at most this long. */
const POLL_MS = 5_000;
const watchers = new Map<string, Set<() => void>>();
/** Wakes on every task's batch: `core.chat.task.events` (CAN-4185). */
const everyTask = new Set<() => void>();
let listening = false;

interface Watcher {
  next(signal: AbortSignal): Promise<void>;
  close(): void;
}

function listen(): void {
  if (listening) return;
  listening = true;
  setCloudChatFeedHandler((root) => {
    watchers.get(root)?.forEach((wake) => wake());
    everyTask.forEach((wake) => wake());
  });
  ensureRealtimeListener().catch((error: unknown) => {
    // Polls only, until the next watcher tries again.
    listening = false;
    log.warn('cloud chat feed listener unavailable', { error });
  });
}

/** A waiter registered in `set`, woken by a batch or a poll interval. */
function waiter(set: Set<() => void>, release: () => void): Watcher {
  listen();
  let pending = false;
  let resolve: (() => void) | null = null;
  const wake = (): void => {
    pending = true;
    resolve?.();
  };
  set.add(wake);
  return {
    async next(signal) {
      if (!pending && !signal.aborted)
        await new Promise<void>((done) => {
          const timer = setTimeout(finish, POLL_MS);
          function finish(): void {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve = null;
            done();
          }
          resolve = finish;
          signal.addEventListener('abort', finish, { once: true });
        });
      pending = false;
    },
    close() {
      set.delete(wake);
      release();
    },
  };
}

/** Wakes `next` once the task commits a batch, or after a poll interval. */
export function watch(task: string): Watcher {
  const set = watchers.get(task) ?? new Set();
  watchers.set(task, set);
  return waiter(set, () => {
    if (set.size === 0) watchers.delete(task);
  });
}

/** Wakes `next` once any task commits a batch, or after a poll interval. */
export function watchEveryTask(): Watcher {
  return waiter(everyTask, () => undefined);
}

/** A batch of a task the caller can see, by its global id. */
export interface VisibleTaskBatch {
  readonly id: number;
  readonly workspaceId: string;
  /** The task's root chat external id. */
  readonly worktreeId: string;
  readonly createdAt: Date;
}

/** The oldest and newest retained batch ids; 0 when none is retained. */
export async function batchIdBounds(): Promise<{
  oldest: number;
  newest: number;
}> {
  const { _min, _max } = await prisma.cloudChatFeedBatch.aggregate({
    _min: { id: true },
    _max: { id: true },
  });
  return { oldest: Number(_min.id ?? 0), newest: Number(_max.id ?? 0) };
}

/**
 * Up to `limit` retained batches of the tasks `userId` can see, as
 * `core.workspace.list` lists their projects, with an id after `after` and
 * not in `exclude`, in id order. `workspaceId` narrows to one project.
 */
export async function visibleTaskBatches(
  userId: number,
  workspaceId: string | null,
  window: {
    readonly after: number;
    readonly exclude: readonly number[];
    readonly limit: number;
  },
): Promise<VisibleTaskBatch[]> {
  const rows = await prisma.cloudChatFeedBatch.findMany({
    where: {
      id: {
        gt: BigInt(window.after),
        notIn: window.exclude.map((id) => BigInt(id)),
      },
      scope: {
        cloudChat: {
          workspace: {
            ...(workspaceId === null ? {} : { externalId: workspaceId }),
            archivedAt: null,
            purgedAt: null,
            account: { userId },
            ...listedWorkspaceOwnerWhere(userId),
          },
        },
      },
    },
    orderBy: { id: 'asc' },
    take: window.limit,
    select: {
      id: true,
      createdAt: true,
      scope: {
        select: {
          cloudChat: {
            select: {
              externalId: true,
              workspace: { select: { externalId: true } },
            },
          },
        },
      },
    },
  });
  return rows.map((row) => ({
    id: Number(row.id),
    workspaceId: row.scope.cloudChat.workspace.externalId,
    worktreeId: row.scope.cloudChat.externalId,
    createdAt: row.createdAt,
  }));
}

/** Each task's revision and the time of its latest change, when it has one. */
export async function taskHeads(
  tasks: readonly string[],
): Promise<Map<string, { revision: number; changedAt: Date }>> {
  const ids = [...new Set(tasks)].filter(isUuid);
  if (ids.length === 0) return new Map();
  const rows = await prisma.cloudChatFeedScope.findMany({
    where: { cloudChat: { externalId: { in: ids } } },
    select: {
      revision: true,
      updatedAt: true,
      cloudChat: { select: { externalId: true } },
    },
  });
  return new Map(
    rows.map((row) => [
      row.cloudChat.externalId,
      { revision: Number(row.revision), changedAt: row.updatedAt },
    ]),
  );
}
