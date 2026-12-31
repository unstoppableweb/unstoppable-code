import type { DesktopCanopyDispatcher } from './desktop-runtime';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
} from './core-chat-command-adapter';
import {
  daemonChatSnapshot,
  daemonTranscriptPage,
  daemonTranscriptBlocks,
} from './daemon-chat-view';
import { isLegacyChatEvent } from './daemon-chat-events-route';
import { legacyChatStateEvent } from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import { logMainProcessError } from '../lib/main-process-logging';
import type {
  CanopyCallerDescriptor,
  CanopyQueryResult,
  CoreChatRuntimeTurn,
} from '@canopy/protocol/canopy-core';
import type {
  ChatStateCommandPort,
  ChatStateSnapshot,
  ChatRuntimeStatus,
} from '@canopy/desktop-shared/types';
import { canopyInternalError } from '@canopy/core-runtime/runtime/errors';
import { desktopChatReader } from './desktop-runtime-identity';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';
import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';

async function qualifyReviewScope(projectId: string): Promise<void> {
  if (projectId !== CODE_REVIEW_CHAT_PROJECT_ID) return;
  const { ensureCodeReviewNamespaceQualification } =
    await import('../lib/code-review-storage-admission');
  await ensureCodeReviewNamespaceQualification();
}

type CoreChatListResult = CanopyQueryResult<'core.chat.list'>;
type QueuedInputs = NonNullable<
  CanopyQueryResult<'core.chat.snapshot.get'>['runtimeByChatId'][string]['queuedInputs']
>;

export function listState(
  status: ChatRuntimeStatus | undefined,
): CoreChatListResult['items'][number]['state'] {
  switch (status) {
    case 'queued':
      return 'queued';
    case 'starting':
    case 'streaming':
    case 'completing':
      return 'running';
    case 'awaiting_input':
      return 'awaiting_user';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    default:
      return 'idle';
  }
}

export async function readDaemonChatScopeSnapshot(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query'> | undefined,
  scope: { projectId: string; worktreeId: string },
  caller: CanopyCallerDescriptor,
): Promise<{
  state: ChatStateSnapshot;
  turnByChatId: Readonly<Record<string, CoreChatRuntimeTurn>>;
  staleChatIds: ReadonlySet<string>;
  queuedInputsByChatId: Readonly<Record<string, QueuedInputs>>;
}> {
  await qualifyReviewScope(scope.projectId);
  const params = {
    scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
  };
  const operation = 'core.chat.snapshot.get';
  let snapshot: CanopyQueryResult<typeof operation>;
  if (dispatcher) {
    snapshot = await dispatcher.query(operation, params, { caller });
  } else {
    const [
      { readChatOnDaemon, onDaemonSession },
      { admitChatReader, unservedChatReader },
      { runWithWorkflowScopeAccess },
    ] = await Promise.all([
      import('./daemon-chat-route'),
      import('./daemon-routable-caller'),
      import('../pipeline-editor/workflow-scope-access'),
    ]);
    if (!admitChatReader(operation)(caller)) throw unservedChatReader();
    snapshot = await readChatOnDaemon(
      runWithWorkflowScopeAccess,
      operation,
      params,
      {
        caller,
        requestId: crypto.randomUUID(),
        metadata: {},
        signal: new AbortController().signal,
      },
      onDaemonSession(operation),
    );
  }
  const turnByChatId: Record<string, CoreChatRuntimeTurn> = {};
  for (const [chatId, runtime] of Object.entries(snapshot.runtimeByChatId))
    if (runtime.turn) turnByChatId[chatId] = runtime.turn;
  const staleChatIds = new Set(
    snapshot.tabs.items
      .filter(
        ({ kind, facts }) =>
          kind === 'chat' && (!facts || facts.staleSession !== undefined),
      )
      .map(({ chatId }) => chatId),
  );
  const queuedInputsByChatId: Record<string, QueuedInputs> = {};
  for (const [chatId, { queuedInputs }] of Object.entries(
    snapshot.runtimeByChatId,
  ))
    if (queuedInputs) queuedInputsByChatId[chatId] = queuedInputs;
  return {
    state: daemonChatSnapshot(snapshot),
    turnByChatId,
    staleChatIds,
    queuedInputsByChatId,
  };
}

export function createDaemonChatStatePort(
  dispatcher: DesktopCanopyDispatcher,
): ChatStateCommandPort {
  const caller = desktopChatReader('chat-state-port');
  const port: ChatStateCommandPort = {
    getState: async ({ projectId, worktreeId }) =>
      (
        await readDaemonChatScopeSnapshot(
          dispatcher,
          { projectId, worktreeId },
          caller,
        )
      ).state,
    getTranscriptPage: async ({
      projectId: workspaceId,
      worktreeId,
      chatId,
      standaloneHistory,
      ...params
    }) =>
      daemonTranscriptPage(
        await dispatcher.query(
          'core.chat.transcript.page',
          {
            ...params,
            scope: { workspaceId, worktreeId, chatId },
            standaloneHistory: standaloneHistory || undefined,
          },
          { caller },
        ),
      ),
    getTranscriptBlocks: async (
      {
        projectId: workspaceId,
        worktreeId,
        chatId,
        standaloneHistory,
        ...params
      },
      signal,
    ) =>
      daemonTranscriptBlocks(
        await dispatcher.query(
          'core.chat.transcript.blocks.page',
          {
            ...params,
            scope: { workspaceId, worktreeId, chatId },
            standaloneHistory: standaloneHistory || undefined,
          },
          { caller, signal },
        ),
      ),
    searchTranscript: (
      { projectId: workspaceId, worktreeId, chatId, target, query },
      signal,
    ) =>
      dispatcher.query(
        'core.chat.transcript.search',
        { scope: { workspaceId, worktreeId, chatId }, target, query },
        { caller, signal },
      ),
    readToolOutput: (request, signal) => {
      const {
        projectId: workspaceId,
        worktreeId,
        chatId,
        requestId,
        standaloneHistory,
        ...params
      } = request;
      void requestId;
      return dispatcher.query(
        'core.chat.toolOutput.read',
        {
          ...params,
          scope: { workspaceId, worktreeId, chatId },
          standaloneHistory: standaloneHistory || undefined,
        },
        { caller, signal },
      );
    },
    readTranscriptContent: (request, signal) => {
      const {
        projectId: workspaceId,
        worktreeId,
        chatId,
        requestId,
        standaloneHistory,
        ...params
      } = request;
      void requestId;
      return dispatcher.query(
        'core.chat.content.read',
        {
          ...params,
          scope: { workspaceId, worktreeId, chatId },
          standaloneHistory: standaloneHistory || undefined,
        },
        { caller, signal },
      );
    },
    readVisual: async (
      {
        projectId: workspaceId,
        worktreeId,
        chatId,
        standaloneHistory,
        reference,
        ...params
      },
      signal,
    ) => {
      const { data, ...range } = await dispatcher.query(
        'core.chat.visual.read',
        {
          ...params,
          scope: { workspaceId, worktreeId, chatId },
          standaloneHistory: standaloneHistory || undefined,
          reference: {
            ...reference,
            heights: reference.heights?.map(([w, h]): [number, number] => [
              w,
              h,
            ]),
          },
        },
        { caller, signal },
      );
      const bytes = Buffer.from(data, 'base64');
      if (
        bytes.length !== range.length ||
        range.offset !== params.offset ||
        range.byteLength !== reference.byteLength ||
        range.sha256 !== reference.sha256
      )
        throw canopyInternalError();
      return { ...range, bytes };
    },
    command: (request, executionOptions) =>
      dispatchTrustedChatCommand(canonicalDaemonChatScope(request), {
        ...createChatCommandDispatchOptions(port, dispatcher, {
          ...caller,
          grants: ['core.chat.write'],
        }),
        daemonOnly: true,
        executionOptions,
      }),
    subscribe: (listener) => {
      const controller = new AbortController();
      const { signal } = controller;
      const opened = dispatcher.openStream(
        'core.chat.events',
        { scope: 'all' },
        {
          caller,
          signal,
          onFrame: (frame) => {
            if (
              !signal.aborted &&
              frame.kind === 'item' &&
              isLegacyChatEvent(frame.item)
            )
              listener(legacyChatStateEvent(frame.item));
          },
        },
      );
      void opened.catch((error: unknown) => {
        if (!signal.aborted)
          logMainProcessError('[chat-state] subscription failed', error);
      });
      return (): void => {
        controller.abort();
        void opened.then(
          (handle) => handle.close(),
          () => undefined,
        );
      };
    },
  };
  return port;
}
