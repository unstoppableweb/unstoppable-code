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

export const CHAT_FEED_CURSOR_EPOCH = WEB_CORE_CURSOR_EPOCH;
const MAX_IN_FLIGHT = 256;
const PAGE = 100;
const PLACEMENT = [
  'provisioning_state',
  'archived_at',
  'purged_at',
  'task_chat_external_id',
];

export interface ChatFeedTask {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId?: string;
}

export interface ChatFeedBatch {
  readonly revision: number;
  readonly chatId: string;
  readonly changed: readonly string[];
  readonly coreMessageIds: readonly string[];
  readonly interactionIds: readonly string[];
  readonly occurredAt: Date;
}

export interface ChatFeedQuestion {
  readonly questions: readonly unknown[];
  readonly toolCallId: string | null;
}

export interface ChatFeedChat {
  readonly title: string | null;
  readonly modelId: string | null;
  readonly createdAt: Date;
  readonly live: boolean;
  readonly task: string;
  readonly sandbox?: CoreChatSandbox;
}

export interface ChatFeedCore {
  readonly runtime: {
    readonly status: string;
    readonly queuedMessageIds: readonly string[];
    readonly activeTurnId?: string;
  };
  readonly messages: ReadonlyMap<string, readonly TranscriptMessage[]>;
  readonly tasks?: readonly CanopyJsonValue[];
  readonly agentWork?: {
    readonly wakeParked: {
      readonly reason: string;
      readonly since: string;
    } | null;
    readonly backgroundWork: CoreChatBackgroundWork | null;
  };
  readonly executionHarness?: AiGatewayHarness;
}

export interface ChatFeedSource {
  authorize(
    session: WebCoreSession,
    task: ChatFeedTask,
  ): Promise<(() => Promise<boolean>) | null>;
  head(task: string): Promise<number>;
  batches(
    task: string,
    after: number,
    limit: number,
  ): Promise<readonly ChatFeedBatch[]>;
  chats(ids: readonly string[]): Promise<ReadonlyMap<string, ChatFeedChat>>;
  fold(session: WebCoreSession, task: ChatFeedTask): Promise<void>;
  core(
    session: WebCoreSession,
    task: ChatFeedTask,
    chatIds: readonly string[],
    meters: boolean,
  ): Promise<ReadonlyMap<string, ChatFeedCore>>;
  questions(
    session: WebCoreSession,
    task: ChatFeedTask,
    chatIds: readonly string[],
  ): Promise<ReadonlyMap<string, ReadonlyMap<string, ChatFeedQuestion>>>;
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

export function chatFeedChanges(
  task: string,
  batch: ChatFeedBatch,
  chat: ChatFeedChat | undefined,
  core?: ChatFeedCore,
  questions?: ReadonlyMap<string, ChatFeedQuestion>,
  sandboxEvents = false,
  agentWorkEvents = false,
): Record<string, unknown>[] {
  const chatId = batch.chatId;
  if (!chat?.live || chat.task !== task)
    return [{ type: 'tab.removed', tabId: chatId }];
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
    ...(fromCore && core?.executionHarness !== undefined
      ? { executionHarness: core.executionHarness }
      : {}),
  };
  const ids = new Set(fromCore ? batch.coreMessageIds : []);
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
          ...(core.tasks === undefined
            ? []
            : [
                {
                  type: 'agent_tasks.replaced',
                  chatId,
                  tasks: [...core.tasks],
                },
              ]),
          ...(!agentWorkEvents || core.agentWork === undefined
            ? []
            : [{ type: 'agent_work.changed', chatId, ...core.agentWork }]),
        ]
      : []),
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
  if (
    changes.length === 0 &&
    !sandboxEvents &&
    batch.changed.includes('sandbox_state')
  )
    return [{ type: 'tab.metadata_patched', tabId: chatId, patch: {} }];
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
  const recheck = await source.authorize(context.session, task);
  let authorized = true;
  const ready =
    recheck === null
      ? undefined
      : async (): Promise<void> => {
          if (!(await recheck())) throw taskNotFound();
        };
  const root = task.worktreeId;
  const watch = source.watch(root);
  try {
    let last = context.from.sequence;
    while (!context.signal.aborted) {
      await source.fold(context.session, task);
      const head = await source.head(root);
      const batches = await source.batches(root, last, PAGE);
      if (batches.length === 0) {
        if (head > last) {
          yield end(snapshotRequired('The changes were pruned.'));
          return;
        }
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

const FOLD_MS = 2_000;
const folds = new Map<string, Promise<void>>();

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
    if (!actor.isOwner && task.chatId === undefined) throw taskNotFound();
    return chatViewerRecheck(session, actor);
  },
  head: async (task) => (await import('@/lib/web-core/chat-feed')).head(task),
  batches: async (task, after, limit) =>
    (await import('@/lib/web-core/chat-feed')).batches(task, after, limit),
  chats: async (ids) => (await import('@/lib/web-core/chat-feed')).chats(ids),
  fold(session, task) {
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
          const { snapshot, toolActivity, keptSettingsWarnings } =
            await conversations.loadOwnedConversationSnapshot(chat);
          const byId = transcript.transcriptMessagesById(
            { ...snapshot, toolActivity, keptSettingsWarnings },
            { meters },
          );
          const executionHarness = await capturedHarness(
            chat,
            snapshot.messages,
          );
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
                      tasks: JSON.parse(
                        JSON.stringify(
                          snapshot.tasks.slice(0, AGENT_TASK_ROW_LIMIT),
                        ),
                      ),
                      agentWork: {
                        wakeParked: snapshot.wakeParked ?? null,
                        backgroundWork: snapshot.backgroundWork ?? null,
                      },
                    }),
              },
            ],
          ];
        } catch (error) {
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
            if (error instanceof WebCoreError) return [];
            throw error;
          }
        },
      ),
    );
    return new Map(read.flat());
  },
  watch(task) {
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
    isRealtimeStreamEnabled,
  ),
};
