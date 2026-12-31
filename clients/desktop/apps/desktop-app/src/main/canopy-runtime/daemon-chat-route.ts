import { runAgentHostRead } from '@canopy/core-client';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  selectAgentHostRoute,
  type AgentHostRoute,
} from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  CORE_CHAT_TRANSCRIPT_SEARCH_SCHEMA_REVISION,
  type CanopyQueryHandler,
  type CanopyQueryHandlerMap,
  type CanopyQueryParams,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { daemonChatReadScope } from './daemon-chat-cowork-scope';
import { pageForCaller } from './daemon-input-bot-origins';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  daemonOnly,
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';
import {
  admitChatReader,
  unservedChatReader,
  withoutTurnRecords,
  type ChatReadAdmission,
} from './daemon-routable-caller';
import type {
  RoutedChatQueryName,
  ChatStateQueries,
  DaemonChatRead,
  ChatStateReadRoute,
  ChatScopeGuard,
  DaemonChatReadTable,
  ChatContentQueries,
  ChatContentReadRoute,
  ChatContentReadCapture,
} from './routed-chat-read-types';

export type {
  ChatStateQueries,
  DaemonChatRead,
  DaemonChatReads,
  ChatStateReadRoute,
  ChatScopeGuard,
  ChatContentQueries,
  DaemonChatContentReads,
  ChatContentReadRoute,
  ChatContentReadCapture,
} from './routed-chat-read-types';

export const daemonSession = (): Promise<ElectronDaemonClient> =>
  openDaemonChatSession('electron-main:chat-reads', ['core.chat.read']);

function unservedDaemonRevision(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'The background service does not serve this chat read.',
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

export function onDaemonSession<Name extends RoutedChatQueryName>(
  operation: Name,
  session: () => Promise<ElectronDaemonClient> = daemonSession,
): DaemonChatRead<Name> {
  return async (params, attempt, signal, metadata) => {
    const client = await session();
    attempt.markReached();
    if (
      operation === 'core.chat.transcript.search' &&
      client.manifest.schemaRevisions?.get(operation) !==
        CORE_CHAT_TRANSCRIPT_SEARCH_SCHEMA_REVISION
    )
      throw unservedDaemonRevision();
    return client.query(operation, params, { signal, metadata });
  };
}

export async function readDaemonChatSendReceipt(
  params: CanopyQueryParams<'core.chat.send.receipt'>,
): Promise<CanopyQueryResult<'core.chat.send.receipt'>['outcome']> {
  const operation = 'core.chat.send.receipt';
  const { daemonScope } = daemonChatReadScope(params.scope);
  const read = onDaemonSession('core.chat.send.receipt');
  const { outcome } = await runAgentHostRead({
    operation,
    daemon: (attempt) => read({ ...params, scope: daemonScope }, attempt),
  });
  return outcome;
}

export async function readChatOnDaemon<Name extends RoutedChatQueryName>(
  guard: ChatScopeGuard,
  operation: Name,
  params: CanopyQueryParams<Name>,
  context: CanopyHandlerContext,
  read: DaemonChatRead<Name>,
): Promise<CanopyQueryResult<Name>> {
  const { scope } = params;
  const { daemonScope, answer } = daemonChatReadScope(scope);
  const daemonParams = { ...params, scope: daemonScope };
  const { deadlineAt, traceparent, tracestate } = context.metadata;
  try {
    const result = await guard(
      { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
      () =>
        runAgentHostRead({
          operation,
          daemon: (attempt) =>
            read(daemonParams, attempt, context.signal, {
              deadlineAt,
              traceparent,
              tracestate,
            }),
        }),
    );
    return answer(result);
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

function routeChatReads<Name extends RoutedChatQueryName>(
  inProcess: {
    readonly [N in Name]?: CanopyQueryHandler<N, CanopyHandlerContext>;
  },
  guard: ChatScopeGuard,
  route: () => AgentHostRoute,
  daemon: DaemonChatReadTable<Name>,
  onDaemonResult:
    | { readonly [N in Name]?: (result: CanopyQueryResult<N>) => void }
    | undefined,
  admit: NoInfer<{ readonly [N in Name]: ChatReadAdmission }>,
): Pick<CanopyQueryHandlerMap<CanopyHandlerContext>, Name> {
  const routed = <Op extends Name>(
    operation: Op,
  ): CanopyQueryHandler<Op, CanopyHandlerContext> => {
    const read = daemon[operation];
    const forCaller = (
      result: CanopyQueryResult<Op>,
      context: CanopyHandlerContext,
    ): CanopyQueryResult<Op> =>
      operation === 'core.chat.transcript.page'
        ? pageForCaller(result, context.caller)
        : result;
    return async (params, context) => {
      if (route() !== 'daemon') {
        const inMain = inProcess[operation];
        if (!inMain) throw daemonOnly(operation);
        return forCaller(await inMain(params, context), context);
      }
      if (!admit[operation](context.caller)) throw unservedChatReader();
      const result = await readChatOnDaemon(
        guard,
        operation,
        params,
        context,
        read,
      );
      onDaemonResult?.[operation]?.(result);
      return forCaller(result, context);
    };
  };
  return Object.fromEntries(
    (Object.keys(daemon) as Name[]).map((operation) => [
      operation,
      routed(operation),
    ]),
  ) as Pick<CanopyQueryHandlerMap<CanopyHandlerContext>, Name>;
}

export function resolveChatStateReadRoute(
  options: { readonly route?: () => AgentHostRoute } = {},
): () => AgentHostRoute {
  return options.route ?? ((): AgentHostRoute => selectAgentHostRoute());
}

export function routeChatContentQueries(
  inProcess: Partial<ChatContentQueries>,
  guard: ChatScopeGuard,
  options: ChatContentReadRoute = {},
  capture?: ChatContentReadCapture,
): ChatContentQueries {
  const daemon = options.daemon;
  const routed = routeChatReads(
    inProcess,
    guard,
    resolveChatStateReadRoute(options),
    {
      'core.chat.content.read':
        daemon?.contentRead ?? onDaemonSession('core.chat.content.read'),
      'core.chat.toolOutput.read':
        daemon?.toolOutputRead ?? onDaemonSession('core.chat.toolOutput.read'),
      'core.chat.visual.read':
        daemon?.visualRead ?? onDaemonSession('core.chat.visual.read'),
      'core.chat.directory.list':
        daemon?.directoryList ?? onDaemonSession('core.chat.directory.list'),
      'core.chat.send.receipt':
        daemon?.sendReceipt ?? onDaemonSession('core.chat.send.receipt'),
    },
    { 'core.chat.toolOutput.read': capture?.toolOutput },
    {
      'core.chat.content.read': admitChatReader('core.chat.content.read'),
      'core.chat.toolOutput.read': admitChatReader('core.chat.toolOutput.read'),
      'core.chat.visual.read': admitChatReader('core.chat.visual.read'),
      'core.chat.directory.list': admitChatReader('core.chat.directory.list'),
      'core.chat.send.receipt': admitChatReader('core.chat.send.receipt'),
    },
  );
  return {
    ...routed,
    'core.chat.content.read': withoutTurnRecords(
      routed['core.chat.content.read'],
    ),
  };
}

export function routeChatStateQueries(
  inProcess: Partial<ChatStateQueries>,
  guard: ChatScopeGuard,
  options: ChatStateReadRoute = {},
): ChatStateQueries {
  const daemon = options.daemon;
  return routeChatReads(
    inProcess,
    guard,
    resolveChatStateReadRoute(options),
    {
      'core.chat.snapshot.get':
        daemon?.snapshot ?? onDaemonSession('core.chat.snapshot.get'),
      'core.chat.list': daemon?.list ?? onDaemonSession('core.chat.list'),
      'core.chat.transcript.search':
        daemon?.transcriptSearch ??
        onDaemonSession('core.chat.transcript.search'),
      'core.chat.transcript.page':
        daemon?.transcriptPage ?? onDaemonSession('core.chat.transcript.page'),
      'core.chat.transcript.blocks.page':
        daemon?.transcriptBlocksPage ??
        onDaemonSession('core.chat.transcript.blocks.page'),
    },
    undefined,
    {
      'core.chat.snapshot.get': admitChatReader('core.chat.snapshot.get'),
      'core.chat.list': admitChatReader('core.chat.list'),
      'core.chat.transcript.search': admitChatReader(
        'core.chat.transcript.search',
      ),
      'core.chat.transcript.page': admitChatReader('core.chat.transcript.page'),
      'core.chat.transcript.blocks.page': admitChatReader(
        'core.chat.transcript.blocks.page',
      ),
    },
  );
}

export {
  routeChatAttachmentPreviewQuery,
  type ChatAttachmentPreviewRoute,
  type ChatAttachmentPreviewScreen,
} from './daemon-chat-attachment-preview-route';
