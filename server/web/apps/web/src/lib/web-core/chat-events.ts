// ---------------------------------------------------------------------------
// `core.chat.events` over the cloud chat change feed (CAN-5476).
//
// One task (its root chat, the protocol `worktreeId`) per stream; at
// revision 6 a scope's `chatId` narrows it to one chat of the task, which a
// shared chat's viewer must name, and their items pass an access recheck
// before each is sent (CAN-6924). Each batch
// the `cloud_chat_feed_record` trigger committed becomes one item at the
// task's revision, with `baseRevision` one less, so a client applies it only
// on top of the snapshot revision it holds. The batch names a chat and the
// columns that changed; the change is built from the chat's current row, so
// a replay converges on the current state. Cursors are revisions: a cursor
// from another epoch, ahead of the task, or older than the retained batches
// asks the client to read `core.chat.snapshot.get` again.
//
// While a stream runs, it folds the task's Core conversation changes into the
// feed first (`fold`). A `core_events` batch names the Core messages it
// upserted; they and the chat's runtime are read from Core when served, so a
// message no longer in Core's snapshot asks the client to read the
// transcript again. A `core_interactions` batch names the questions Core
// raised or settled (CAN-5709): each one still pending is upserted with its
// questions as the REST interactions route presents them, keyed by the Core
// interaction id `core.chat.question.respond` takes; any other is removed.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_CHAT_EVENTS_AGENT_WORK_REVISION,
  CORE_CHAT_EVENTS_SANDBOX_REVISION,
  CORE_QUERY_DEFINITIONS,
  CORE_STREAM_DEFINITIONS,
  type CanopyJsonValue,
  type CanopyStreamCursor,
  type CoreChatBackgroundWork,
  type CoreChatSandbox,
} from '@canopy/protocol/canopy-core';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';
import { AGENT_TASK_ROW_LIMIT } from '@canopy/protocol/cloud-session';
import type { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WEB_CORE_CURSOR_EPOCH } from '@/lib/web-core/identity';
import {
  defineWebCoreStream,
  refuse,
  WebCoreError,
  type WebCoreDomainOperation,
  type WebCoreStreamFrame,
  type WebCoreStreamStart,
} from '@/lib/web-core/operations';

const EVENTS = CORE_STREAM_DEFINITIONS['core.chat.events'];
type EventsParams = z.output<typeof EVENTS.params>;
type TranscriptMessage = z.input<
  (typeof CORE_QUERY_DEFINITIONS)['core.chat.transcript.page']['result']
>['messages'][number];

const log = loggerFor('web-core');

/**
 * The web core's cursor epoch, which core.events.ack takes: a revision is
 * the feed's own sequence, so a cursor from another stream is refused only
 * when ahead of the task.
 */
export const CHAT_FEED_CURSOR_EPOCH = WEB_CORE_CURSOR_EPOCH;
const MAX_IN_FLIGHT = 256;
const PAGE = 100;
/** Columns whose change makes a chat appear in, or leave, the task. */
const PLACEMENT = [
  'provisioning_state',
  'archived_at',
  'purged_at',
  'task_chat_external_id',
];

export interface ChatFeedTask {
  readonly projectId: string;
  /** The root chat's external id, lowercase. */
  readonly worktreeId: string;
  /** Revision 6: the one chat of the task the stream carries, lowercase. */
  readonly chatId?: string;
}

export interface ChatFeedBatch {
  readonly revision: number;
  readonly chatId: string;
  readonly changed: readonly string[];
  /** For a `core_events` batch, the Core messages it upserted. */
  readonly coreMessageIds: readonly string[];
  /** For a `core_interactions` batch, the Core questions it raised or settled. */
  readonly interactionIds: readonly string[];
  readonly occurredAt: Date;
}

/** A question a chat's agent waits on, as the REST interactions route lists it. */
export interface ChatFeedQuestion {
  readonly questions: readonly unknown[];
  /** The tool call that asked, when Core names it. */
  readonly toolCallId: string | null;
}

/** A chat's current row, as the feed serves it. */
export interface ChatFeedChat {
  readonly title: string | null;
  readonly modelId: string | null;
  readonly createdAt: Date;
  /** READY, neither archived nor purged. */
  readonly live: boolean;
  /** The root chat of its task. */
  readonly task: string;
  /** Its sandbox as the web core last saw it (CAN-6766); the feed always reads it. */
  readonly sandbox?: CoreChatSandbox;
}

/** A v2 chat's Core state now, as the feed serves it. */
export interface ChatFeedCore {
  readonly runtime: {
    readonly status: string;
    readonly queuedMessageIds: readonly string[];
    /** The running turn's id, as core.chat.turn.cancel takes it (CAN-4185). */
    readonly activeTurnId?: string;
  };
  /**
   * Transcript messages by Core message id, in transcript order; a hidden
   * row maps to none.
   */
  readonly messages: ReadonlyMap<string, readonly TranscriptMessage[]>;
  /**
   * The chat's agent task rows as JSON, when its snapshot reports tasks
   * (CAN-5976); absent while its agent tasks are off.
   */
  readonly tasks?: readonly CanopyJsonValue[];
  /**
   * Its paused wake turns and background work, as core.chat.agentWork.get
   * reads them (CAN-6746); absent with `tasks`.
   */
  readonly agentWork?: {
    readonly wakeParked: {
      readonly reason: string;
      readonly since: string;
    } | null;
    readonly backgroundWork: CoreChatBackgroundWork | null;
  };
  /**
   * The harness of the model that last answered, as the snapshot names it
   * (CAN-6777); absent when no answer names a binding or the read failed.
   */
  readonly executionHarness?: AiGatewayHarness;
}

export interface ChatFeedSource {
  /**
   * Resolves when the caller may read the stream: null for the task's owner,
   * or the recheck each item of a shared chat's viewer passes before it is
   * sent; a typed not_found otherwise.
   */
  authorize(
    session: WebCoreSession,
    task: ChatFeedTask,
  ): Promise<(() => Promise<boolean>) | null>;
  /** The task's revision, 0 before its first change. */
  head(task: string): Promise<number>;
  /** Up to `limit` retained batches after `after`, in revision order. */
  batches(
    task: string,
    after: number,
    limit: number,
  ): Promise<readonly ChatFeedBatch[]>;
  chats(ids: readonly string[]): Promise<ReadonlyMap<string, ChatFeedChat>>;
  /** Folds the task's new Core conversation changes into its feed. */
  fold(session: WebCoreSession, task: ChatFeedTask): Promise<void>;
  /** The chats' Core state; a chat it cannot read (v1) is absent. */
  /** `meters`: the subscription asked for revision 2 (CAN-6509). */
  core(
    session: WebCoreSession,
    task: ChatFeedTask,
    chatIds: readonly string[],
    meters: boolean,
  ): Promise<ReadonlyMap<string, ChatFeedCore>>;
  /**
   * Each chat's pending questions by Core interaction id; a chat it cannot
   * read (v1, or one that left the task) is absent.
   */
  questions(
    session: WebCoreSession,
    task: ChatFeedTask,
    chatIds: readonly string[],
  ): Promise<ReadonlyMap<string, ReadonlyMap<string, ChatFeedQuestion>>>;
  /** Wakes `next` on the task's next committed batch (or a poll). */
  watch(task: string): {
    next(signal: AbortSignal): Promise<void>;
    close(): void;
  };
}

const at = (sequence: number): CanopyStreamCursor => ({
  daemonEpoch: CHAT_FEED_CURSOR_EPOCH,
  sequence,
});

const snapshotRequired = (message: string): WebCoreError =>
  refuse('failed_precondition', message, {
    code: 'core.chat.snapshotRequired',
    retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
  });

const taskNotFound = (): WebCoreError =>
  refuse('not_found', 'The task was not found.', {
    code: 'core.chat.notFound',
  });

function taskOf(scope: EventsParams['scope']): ChatFeedTask {
  if (scope === 'all')
    throw refuse(
      'capability_unavailable',
      'This core streams one task at a time.',
      { details: { unsupported: ['scope'] } },
    );
  return {
    projectId: scope.projectId.toLowerCase(),
    worktreeId: scope.worktreeId.toLowerCase(),
    ...(scope.chatId === undefined
      ? {}
      : { chatId: scope.chatId.toLowerCase() }),
  };
}

/** The protocol changes for one batch, from the chat's current row. */
export function chatFeedChanges(
  task: string,
  batch: ChatFeedBatch,
  chat: ChatFeedChat | undefined,
  core?: ChatFeedCore,
  questions?: ReadonlyMap<string, ChatFeedQuestion>,
  /** The subscription asked for revision 3, which carries sandbox.changed. */
  sandboxEvents = false,
  /** The subscription asked for revision 5, which carries agent_work.changed. */
  agentWorkEvents = false,
): Record<string, unknown>[] {
  const chatId = batch.chatId;
  if (!chat?.live || chat.task !== task)
    return [{ type: 'tab.removed', tabId: chatId }];
  // A tab the client may not hold, or whose transcript it must read again.
  const reread = {
    type: 'transcript.updated',
    chatId,
    transcript: {},
    reset: true,
  };
  if (batch.changed.some((column) => PLACEMENT.includes(column)))
    return [
      {
        type: 'tab.upserted',
        tab: {
          id: chatId,
          title: chat.title ?? '',
          kind: 'chat',
          messages: [],
          createdAt: chat.createdAt.toISOString(),
          modelId: chat.modelId,
        },
      },
      reread,
    ];
  const fromCore = batch.changed.includes('core_events');
  const patch = {
    ...(batch.changed.includes('title') ? { title: chat.title ?? '' } : {}),
    ...(batch.changed.includes('model_definition_id')
      ? { modelId: chat.modelId }
      : {}),
    // The harness the chat's answers run on, as the web's picker learns it
    // after each turn (CAN-6777). Only a known one: an event adds or
    // confirms a harness and never lifts it.
    ...(fromCore && core?.executionHarness !== undefined
      ? { executionHarness: core.executionHarness }
      : {}),
  };
  const ids = new Set(fromCore ? batch.coreMessageIds : []);
  // The batch's shown messages, in transcript order, when they are its tail:
  // an upsert is placed after the client's last message, so any other
  // placement is a reread.
  const shown = core
    ? [...core.messages].flatMap(([id, messages]) =>
        messages.length > 0 ? [id] : [],
      )
    : [];
  const from = shown.findIndex((id) => ids.has(id));
  const tail = from === -1 ? [] : shown.slice(from);
  const placed = tail.every((id) => ids.has(id));
  const changes = [
    ...(Object.keys(patch).length > 0
      ? [{ type: 'tab.metadata_patched', tabId: chatId, patch }]
      : []),
    // A continued or rebound session restarts the transcript's versions; a
    // message Core no longer serves, or that is not the transcript's tail
    // (or a chat Core cannot read), is reread.
    ...(batch.changed.includes('core_agent_session_id') ||
    (fromCore &&
      (!core || !placed || [...ids].some((id) => !core.messages.has(id))))
      ? [reread]
      : []),
    ...(fromCore && core
      ? [
          ...(placed ? tail : []).flatMap((id) =>
            (core.messages.get(id) ?? []).map((message) => ({
              type: 'message.upserted',
              chatId,
              message,
            })),
          ),
          {
            type: 'runtime.patched',
            chatId,
            runtime: {
              status: core.runtime.status,
              queuedMessageIds: [...core.runtime.queuedMessageIds],
              ...(core.runtime.activeTurnId === undefined
                ? {}
                : { activeTurnId: core.runtime.activeTurnId }),
            },
          },
          // The whole list: a task can change with no row of its own.
          ...(core.tasks === undefined
            ? []
            : [
                {
                  type: 'agent_tasks.replaced',
                  chatId,
                  tasks: [...core.tasks],
                },
              ]),
          // As they stand, with every batch: the client compares them to
          // what it shows (CAN-6746).
          ...(!agentWorkEvents || core.agentWork === undefined
            ? []
            : [{ type: 'agent_work.changed', chatId, ...core.agentWork }]),
        ]
      : []),
    // Only the state: a sandbox waking never reorders the chat or marks it
    // unread (CAN-6766).
    ...(sandboxEvents &&
    batch.changed.includes('sandbox_state') &&
    chat.sandbox !== undefined
      ? [{ type: 'sandbox.changed', chatId, sandbox: { ...chat.sandbox } }]
      : []),
    ...(batch.changed.includes('core_interactions') && questions
      ? batch.interactionIds.map((requestId) => {
          const pending = questions.get(requestId);
          return pending
            ? {
                type: 'pending_question.upserted',
                question: {
                  requestId,
                  chatId,
                  questions: [...pending.questions],
                  ...(pending.toolCallId === null
                    ? {}
                    : { toolUseId: pending.toolCallId }),
                },
              }
            : { type: 'pending_question.removed', requestId, chatId };
        })
      : []),
  ];
  // A sandbox change for a reader before revision 3 changes nothing it
  // shows: an empty patch keeps its revisions contiguous (CAN-6766).
  if (
    changes.length === 0 &&
    !sandboxEvents &&
    batch.changed.includes('sandbox_state')
  )
    return [{ type: 'tab.metadata_patched', tabId: chatId, patch: {} }];
  // An item changes something: a batch whose chat Core could not read here
  // (one leaving the task) has the client read it again.
  return changes.length > 0 ? changes : [reread];
}

async function open(
  source: ChatFeedSource,
  session: WebCoreSession,
  params: EventsParams,
): Promise<WebCoreStreamStart> {
  const task = taskOf(params.scope);
  await source.authorize(session, task);
  const head = await source.head(task.worktreeId);
  const cursor = params.cursor ?? null;
  if (cursor === null) {
    // As the daemon replays its latest entry for a null cursor: a client
    // whose snapshot is older sees the gap at once and reads it again.
    const latest =
      head > 0 ? await source.batches(task.worktreeId, head - 1, 1) : [];
    return {
      from: at(latest.length > 0 ? head - 1 : head),
      acceptedCursor: null,
      maxInFlight: MAX_IN_FLIGHT,
    };
  }
  if (cursor.daemonEpoch !== CHAT_FEED_CURSOR_EPOCH || cursor.sequence > head)
    throw snapshotRequired('The cursor is not a revision of this task.');
  if (cursor.sequence < head) {
    const [next] = await source.batches(task.worktreeId, cursor.sequence, 1);
    if (next?.revision !== cursor.sequence + 1)
      throw snapshotRequired('The changes after the cursor were pruned.');
  }
  return { from: cursor, acceptedCursor: cursor, maxInFlight: MAX_IN_FLIGHT };
}

async function* frames(
  source: ChatFeedSource,
  context: {
    readonly session: WebCoreSession;
    readonly params: unknown;
    readonly from: CanopyStreamCursor;
    readonly signal: AbortSignal;
  },
): AsyncGenerator<WebCoreStreamFrame> {
  const stored = EVENTS.params.safeParse(context.params);
  if (!stored.success)
    throw refuse('internal', 'The subscription params are unreadable.');
  const task = taskOf(stored.data.scope);
  // Every (re)connect checks access again; a viewer's items, each time.
  const recheck = await source.authorize(context.session, task);
  // A viewer's access is checked in full again (share, scope and chat) on
  // every wake that delivers items, unless the check above has not yet been
  // followed by a wait.
  let authorized = true;
  const ready =
    recheck === null
      ? undefined
      : async (): Promise<void> => {
          if (!(await recheck())) throw taskNotFound();
        };
  const root = task.worktreeId;
  // Registered before the first read, so no commit in between is missed.
  const watch = source.watch(root);
  try {
    let last = context.from.sequence;
    while (!context.signal.aborted) {
      await source.fold(context.session, task);
      // Read first: every batch up to it is committed, so none is missing
      // below it unless pruned.
      const head = await source.head(root);
      const batches = await source.batches(root, last, PAGE);
      if (batches.length === 0) {
        if (head > last) {
          yield end(snapshotRequired('The changes were pruned.'));
          return;
        }
        // A wait can outlast the access it began with.
        authorized = false;
        await watch.next(context.signal);
        continue;
      }
      if (recheck !== null && !authorized)
        await source.authorize(context.session, task);
      authorized = false;
      const chats = await source.chats([
        root,
        ...batches.map((batch) => batch.chatId),
      ]);
      // The root closed into another task, or is gone: this task is no more.
      if (chats.get(root)?.task !== root) {
        yield end(taskNotFound());
        return;
      }
      const live = (column: string) => [
        ...new Set(
          batches.flatMap((batch) => {
            const chat = chats.get(batch.chatId);
            return batch.changed.includes(column) &&
              chat?.live &&
              chat.task === root &&
              (task.chatId === undefined || batch.chatId === task.chatId)
              ? [batch.chatId]
              : [];
          }),
        ),
      ];
      const followed = live('core_events');
      const asked = live('core_interactions');
      const core =
        followed.length > 0
          ? await source.core(
              context.session,
              task,
              followed,
              // Meters come with revision 2 and every later one.
              stored.data.revision !== undefined,
            )
          : new Map<string, ChatFeedCore>();
      const questions =
        asked.length > 0
          ? await source.questions(context.session, task, asked)
          : new Map<string, ReadonlyMap<string, ChatFeedQuestion>>();
      for (const batch of batches) {
        if (batch.revision !== last + 1) {
          yield end(snapshotRequired('The changes were pruned.'));
          return;
        }
        const other = task.chatId !== undefined && batch.chatId !== task.chatId;
        // Another chat's time is its activity too: the narrowed stream sends
        // its own.
        const occurredAt = (
          other ? new Date() : batch.occurredAt
        ).toISOString();
        const eventId = `${root}:${String(batch.revision)}`;
        yield {
          kind: 'item',
          cursor: at(batch.revision),
          itemId: eventId,
          occurredAt,
          ...(ready === undefined ? {} : { ready }),
          item: {
            schemaVersion: 1,
            eventId,
            occurredAt,
            projectId: task.projectId,
            worktreeId: root,
            baseRevision: batch.revision - 1,
            revision: batch.revision,
            // Another chat's change keeps a narrowed stream's revisions
            // contiguous and names nothing of that chat.
            changes: other
              ? [
                  {
                    type: 'tab.metadata_patched',
                    tabId: task.chatId,
                    patch: {},
                  },
                ]
              : chatFeedChanges(
                  root,
                  batch,
                  chats.get(batch.chatId),
                  core.get(batch.chatId),
                  questions.get(batch.chatId),
                  // Each later revision keeps revision 3's sandbox.changed
                  // and revision 5's agent_work.changed.
                  (stored.data.revision ?? 0) >=
                    CORE_CHAT_EVENTS_SANDBOX_REVISION,
                  (stored.data.revision ?? 0) >=
                    CORE_CHAT_EVENTS_AGENT_WORK_REVISION,
                ),
          },
        };
        last = batch.revision;
      }
    }
  } finally {
    watch.close();
  }
}

function end(error: WebCoreError): WebCoreStreamFrame {
  return { kind: 'end', outcome: 'error', error: error.payload };
}

export const WEB_CORE_CHAT_EVENT_HANDLERS = { open, frames };

/** At most one fold per task on this pod at a time, and one per interval. */
const FOLD_MS = 2_000;
const folds = new Map<string, Promise<void>>();

/**
 * Folds each live v2 chat of the task. A failure is logged and retried by the
 * next fold: tab changes keep flowing while Core is unavailable.
 */
async function foldTask(
  session: WebCoreSession,
  task: ChatFeedTask,
): Promise<void> {
  try {
    const [feed, { chatInScope }, { foldCloudChatFromCore }] =
      await Promise.all([
        import('@/lib/web-core/chat-feed'),
        import('@/lib/web-core/chat'),
        import('@/lib/web-core/chat-session-status'),
      ]);
    const scope = { workspaceId: task.projectId, worktreeId: task.worktreeId };
    for (const followed of await feed.followed(task.worktreeId)) {
      if (task.chatId !== undefined && followed.chatId !== task.chatId)
        continue;
      try {
        const { chat } = await chatInScope(
          session,
          scope,
          followed.chatId,
          'VIEW',
        );
        await foldCloudChatFromCore(followed, chat);
      } catch (error) {
        log.warn('cloud chat feed fold failed', { error });
      }
    }
  } catch (error) {
    log.warn('cloud chat feed fold failed', { error });
  }
}

/** The cloud chats' feed, with Prisma loaded only when a stream runs. */
export const CLOUD_CHAT_FEED: ChatFeedSource = {
  async authorize(session, task) {
    const [{ chatInScope }, { chatViewerRecheck }] = await Promise.all([
      import('@/lib/web-core/chat'),
      import('@/lib/web-core/events'),
    ]);
    const { actor } = await chatInScope(
      session,
      { workspaceId: task.projectId, worktreeId: task.worktreeId },
      task.chatId ?? task.worktreeId,
      'VIEW',
    );
    // A shared chat's viewer sees that chat, never its task's other tabs,
    // as core.chat.list lists the owner's chats only: they name it.
    if (!actor.isOwner && task.chatId === undefined) throw taskNotFound();
    return chatViewerRecheck(session, actor);
  },
  head: async (task) => (await import('@/lib/web-core/chat-feed')).head(task),
  batches: async (task, after, limit) =>
    (await import('@/lib/web-core/chat-feed')).batches(task, after, limit),
  chats: async (ids) => (await import('@/lib/web-core/chat-feed')).chats(ids),
  fold(session, task) {
    // A narrowed fold reads one chat, so it never stands in for the task's.
    const key = `${task.worktreeId}:${task.chatId ?? ''}`;
    const running = folds.get(key);
    if (running) return running;
    const run = foldTask(session, task).finally(() => {
      setTimeout(() => folds.delete(key), FOLD_MS).unref();
    });
    folds.set(key, run);
    return run;
  },
  async core(session, task, chatIds, meters) {
    const [
      { chatInScope, runtimeOf, capturedHarness },
      conversations,
      transcript,
    ] = await Promise.all([
      import('@/lib/web-core/chat'),
      import('@/lib/cloud/cloud-conversation-service'),
      import('@/lib/web-core/transcript'),
    ]);
    const scope = { workspaceId: task.projectId, worktreeId: task.worktreeId };
    const read = await Promise.all(
      chatIds.map(async (chatId): Promise<[string, ChatFeedCore][]> => {
        try {
          const { chat } = await chatInScope(session, scope, chatId, 'VIEW');
          if (chat.protocolVersion !== 2) return [];
          // Untyped Core failures pause the stream, which resumes later.
          const { snapshot, toolActivity, keptSettingsWarnings } =
            await conversations.loadOwnedConversationSnapshot(chat);
          const byId = transcript.transcriptMessagesById(
            { ...snapshot, toolActivity, keptSettingsWarnings },
            { meters },
          );
          // The same derivation the snapshot serves (CAN-6777).
          const executionHarness = await capturedHarness(
            chat,
            snapshot.messages,
          );
          // A member's live turn arrives with its author, as on the page.
          const attach = await transcript.turnAuthorsOf(
            [...byId.values()].flat(),
            snapshot.turns,
            async (ids) =>
              (
                await import('@/lib/cloud/cloud-chat-turn-authors')
              ).getCloudChatTurnAuthors(chat.chatId, ids),
          );
          return [
            [
              chatId,
              {
                runtime: runtimeOf(snapshot),
                messages: new Map(
                  [...byId].map(([id, shown]) => [id, shown.map(attach)]),
                ),
                ...(executionHarness === null ? {} : { executionHarness }),
                ...(snapshot.tasks === undefined
                  ? {}
                  : {
                      // JSON as the wire carries it, as core.chat.snapshot.get sends it.
                      tasks: JSON.parse(
                        JSON.stringify(
                          snapshot.tasks.slice(0, AGENT_TASK_ROW_LIMIT),
                        ),
                      ),
                      // As core.chat.agentWork.get reads them (CAN-6746).
                      agentWork: {
                        wakeParked: snapshot.wakeParked ?? null,
                        backgroundWork: snapshot.backgroundWork ?? null,
                      },
                    }),
              },
            ],
          ];
        } catch (error) {
          // A chat that just left the task, or an unreadable row: the client
          // reads the transcript again instead.
          if (error instanceof WebCoreError) return [];
          throw error;
        }
      }),
    );
    return new Map(read.flat());
  },
  async questions(session, task, chatIds) {
    const [
      { chatInScope },
      { listCloudChatInteractions },
      { secretRequestAsQuestions },
    ] = await Promise.all([
      import('@/lib/web-core/chat'),
      import('@/lib/cloud/cloud-chat-interactions'),
      import('@/lib/cloud/agent-interaction-wire'),
    ]);
    const scope = { workspaceId: task.projectId, worktreeId: task.worktreeId };
    const read = await Promise.all(
      chatIds.map(
        async (chatId): Promise<[string, Map<string, ChatFeedQuestion>][]> => {
          try {
            const { chat } = await chatInScope(session, scope, chatId, 'VIEW');
            if (chat.protocolVersion !== 2) return [];
            // Untyped Core failures pause the stream, which resumes later.
            const pending = await listCloudChatInteractions(chat);
            return [
              [
                chatId,
                new Map(
                  pending.flatMap((interaction) =>
                    interaction.kind === 'approval'
                      ? []
                      : [
                          [
                            interaction.id,
                            {
                              // A secret request as the snapshot carries it.
                              questions:
                                interaction.kind === 'question'
                                  ? interaction.questions
                                  : secretRequestAsQuestions(interaction),
                              toolCallId: interaction.toolCallId,
                            },
                          ] as const,
                        ],
                  ),
                ),
              ],
            ];
          } catch (error) {
            // A chat that just left the task changes no question.
            if (error instanceof WebCoreError) return [];
            throw error;
          }
        },
      ),
    );
    return new Map(read.flat());
  },
  watch(task) {
    // Synchronous registration; the listener module loads with the watcher.
    let watcher: ReturnType<ChatFeedSource['watch']> | null = null;
    const loaded = import('@/lib/web-core/chat-feed').then((feed) => {
      watcher = feed.watch(task);
      return watcher;
    });
    return {
      next: async (signal) => (await loaded).next(signal),
      close: () => {
        if (watcher) watcher.close();
        else void loaded.then((late) => late.close());
      },
    };
  },
};

export const WEB_CORE_CHAT_EVENT_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.chat.events': defineWebCoreStream(
    'core.chat.events',
    EVENTS,
    ({ session, params }) => open(CLOUD_CHAT_FEED, session, params),
    (context) => frames(CLOUD_CHAT_FEED, context),
    // Items reach the client only over the connection's push stream.
    isRealtimeStreamEnabled,
  ),
};
