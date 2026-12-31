import {
  CanopyClientError,
  runAgentHostRead,
  type AgentHostReadAttempt,
} from '@canopy/core-client';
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
  type CanopyQueryRequestMetadata,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { daemonChatReadScope } from './daemon-chat-cowork-scope';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { openDaemonChatSession } from './daemon-chat-session';
import {
  admitChatReader,
  unservedChatReader,
  type ChatReadAdmission,
} from './daemon-routable-caller';

/*
 * CAN-6995 S7b-1: the dispatcher's chat reads follow the agent host route.
 * Under `in_process`, which production compiles to, the in-process handlers
 * answer as before. Under `daemon` the read goes to the daemon and nowhere
 * else: Electron main holds no reader of the daemon-owned chat store then, so
 * a daemon that was never reached throws typed instead of falling back, and a
 * reached daemon's refusal stays typed.
 *
 * CAN-9913 7.3a/7.3b: the transcript, content, tool output, visual, directory
 * and send receipt reads follow the same route. Every routed read reaches the
 * daemon through `readChatOnDaemon` and nothing else, so each one gets the
 * same treatment: an external authority or worker target is refused, the
 * local authority id is dropped, the workflow scope's pinned-owner check
 * (CAN-8244 01f1) runs before and after the read, and the caller's abort
 * signal, deadline and trace context are forwarded.
 *
 * Why the local authority id is dropped: `local-desktop` names Electron main's
 * own authority, not the daemon's. The daemon takes its authority from the
 * caller's peer session. Its chat read handlers ignore `scope.authorityId`
 * today, but the daemon's search host already compares it with that derived
 * authority and refuses a mismatch. Forwarding the Electron-side id would make
 * every routed read fail once a chat read adds the same check, so no routed
 * read sends it.
 *
 * CAN-9199 (Ruling 16:09 Dec 13): transcript search is routed only for
 * callers main vouches for (never a Remote Control bridge), and only to a
 * daemon whose search honors the wire cancel, so an abandoned search stops
 * scanning there. Every routed read, search included (CAN-9913, Mike Q4),
 * admits by caller (CAN-9199 read admission, `isDaemonRoutableChatReader`);
 * `admit` is required.
 */

type RoutedChatQueryName =
  | 'core.chat.attachmentPreview.bytes'
  | 'core.chat.snapshot.get'
  | 'core.chat.list'
  | 'core.chat.transcript.search'
  | 'core.chat.transcript.page'
  | 'core.chat.transcript.blocks.page'
  | 'core.chat.content.read'
  | 'core.chat.toolOutput.read'
  | 'core.chat.visual.read'
  | 'core.chat.directory.list'
  | 'core.chat.send.receipt';

type ChatStateQueryName =
  | 'core.chat.snapshot.get'
  | 'core.chat.list'
  | 'core.chat.transcript.search'
  | 'core.chat.transcript.page'
  | 'core.chat.transcript.blocks.page';
export type ChatStateQueries = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  ChatStateQueryName
>;

/** The workspace scope every routed chat read carries. */
interface RoutedChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly authorityId?: string;
  readonly targetId?: string;
}

/**
 * Rejects external authority or worker-target selectors before a daemon
 * read, as the in-process handlers' `requireScope` does on their own route.
 */
function refuseExternalChatSelector(scope: RoutedChatScope): void {
  if (
    scope.targetId !== undefined ||
    (scope.authorityId !== undefined &&
      scope.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID)
  )
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The selected chat authority or target is unavailable.',
      retry: { kind: 'never' },
    });
}

/** One routed read's daemon side: the params it sends, nothing else. */
export type DaemonChatRead<Name extends RoutedChatQueryName> = (
  params: CanopyQueryParams<Name>,
  attempt: AgentHostReadAttempt,
  signal?: AbortSignal,
  metadata?: CanopyQueryRequestMetadata,
) => Promise<CanopyQueryResult<Name>>;

/** The daemon's side of a routed chat read; tests inject one. */
export interface DaemonChatReads {
  readonly snapshot: DaemonChatRead<'core.chat.snapshot.get'>;
  readonly list: DaemonChatRead<'core.chat.list'>;
  readonly transcriptSearch?: DaemonChatRead<'core.chat.transcript.search'>;
  readonly transcriptPage: DaemonChatRead<'core.chat.transcript.page'>;
  readonly transcriptBlocksPage: DaemonChatRead<'core.chat.transcript.blocks.page'>;
}

export interface ChatStateReadRoute {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatReads;
}

/** Electron main's own daemon session for chat reads. */
export const daemonSession = (): Promise<ElectronDaemonClient> =>
  openDaemonChatSession('electron-main:chat-reads', ['core.chat.read']);

/** A daemon without the revision a route needs: refresh, never fall back. */
function unservedDaemonRevision(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'The background service does not serve this chat read.',
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

/**
 * The default daemon side: `operation` on Electron main's own session. A
 * search goes only to a daemon that honors its cancel (revision 2).
 */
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

/**
 * The workflow scope's pinned-owner check, run before and after a read.
 * Injected so this module stays off the chat store's import graph.
 */
export type ChatScopeGuard = <T>(
  scope: { projectId: string; worktreeId: string },
  run: () => Promise<T>,
) => Promise<T>;

/**
 * The one way a routed chat read reaches the daemon. It refuses an external
 * selector, drops the local authority id, sends a legacy standalone-chat
 * scope as its cowork workspace's `home` scope (CAN-9909 8a-H SC-2; the
 * daemon refuses the raw alias), runs the read inside the workflow scope
 * guard and hands the caller's signal and request metadata to `read`. A
 * result naming the canonical scope answers under the caller's own. The
 * dispatcher keeps only operation errors typed, so a client error is
 * rethrown as one with the same payload.
 */
export async function readChatOnDaemon<Name extends RoutedChatQueryName>(
  guard: ChatScopeGuard,
  operation: Name,
  params: CanopyQueryParams<Name>,
  context: CanopyHandlerContext,
  read: DaemonChatRead<Name>,
): Promise<CanopyQueryResult<Name>> {
  // Every routed read's params carry a RoutedChatScope.
  const { scope } = params;
  refuseExternalChatSelector(scope);
  const { authorityId: _localAuthority, ...localScope } = scope;
  void _localAuthority;
  const { daemonScope, answer } = daemonChatReadScope(localScope, scope);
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
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/**
 * Each read's daemon side: the injected one, else `onDaemonSession` named by
 * its literal, so the census proves each send (CAN-7837).
 */
type DaemonChatReadTable<Name extends RoutedChatQueryName> = {
  readonly [N in Name]: DaemonChatRead<N>;
};

/**
 * The reads `daemon` names, each answered where the agent host route says: in
 * process, or on the daemon through `readChatOnDaemon` and nowhere else.
 * `onDaemonResult` sees a daemon answer before the dispatcher does.
 */
function routeChatReads<Name extends RoutedChatQueryName>(
  inProcess: Pick<CanopyQueryHandlerMap<CanopyHandlerContext>, Name>,
  guard: ChatScopeGuard,
  route: () => AgentHostRoute,
  daemon: DaemonChatReadTable<Name>,
  onDaemonResult:
    | { readonly [N in Name]?: (result: CanopyQueryResult<N>) => void }
    | undefined,
  // Required for every read routed: a routed read without one fails tsc.
  admit: NoInfer<{ readonly [N in Name]: ChatReadAdmission }>,
): Pick<CanopyQueryHandlerMap<CanopyHandlerContext>, Name> {
  const routed = <Op extends Name>(
    operation: Op,
  ): CanopyQueryHandler<Op, CanopyHandlerContext> => {
    const read = daemon[operation];
    return async (params, context) => {
      if (route() !== 'daemon') return inProcess[operation](params, context);
      // Refused before anything reaches the daemon.
      if (!admit[operation](context.caller)) throw unservedChatReader();
      const result = await readChatOnDaemon(
        guard,
        operation,
        params,
        context,
        read,
      );
      onDaemonResult?.[operation]?.(result);
      return result;
    };
  };
  return Object.fromEntries(
    (Object.keys(daemon) as Name[]).map((operation) => [
      operation,
      routed(operation),
    ]),
  ) as Pick<CanopyQueryHandlerMap<CanopyHandlerContext>, Name>;
}

/** Where routed chat reads run: the injected route, else the compiled one. */
export function resolveChatStateReadRoute(
  options: { readonly route?: () => AgentHostRoute } = {},
): () => AgentHostRoute {
  return options.route ?? ((): AgentHostRoute => selectAgentHostRoute());
}

type ChatContentQueryName =
  | 'core.chat.content.read'
  | 'core.chat.toolOutput.read'
  | 'core.chat.visual.read'
  | 'core.chat.directory.list'
  | 'core.chat.send.receipt';
export type ChatContentQueries = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  ChatContentQueryName
>;

/** The daemon's side of a routed chat content read; tests inject one. */
export interface DaemonChatContentReads {
  readonly contentRead: DaemonChatRead<'core.chat.content.read'>;
  readonly toolOutputRead: DaemonChatRead<'core.chat.toolOutput.read'>;
  readonly visualRead: DaemonChatRead<'core.chat.visual.read'>;
  readonly directoryList: DaemonChatRead<'core.chat.directory.list'>;
  readonly sendReceipt: DaemonChatRead<'core.chat.send.receipt'>;
}

export interface ChatContentReadRoute {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatContentReads;
}

/** Captures daemon-routed content reads that legacy IPC wrappers still project. */
export interface ChatContentReadCapture {
  readonly toolOutput?: (
    result: CanopyQueryResult<'core.chat.toolOutput.read'>,
  ) => void;
}

/** The chat content reads, each answered where the agent host route says. */
export function routeChatContentQueries(
  inProcess: ChatContentQueries,
  guard: ChatScopeGuard,
  options: ChatContentReadRoute = {},
  capture?: ChatContentReadCapture,
): ChatContentQueries {
  const daemon = options.daemon;
  return routeChatReads(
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
    // The legacy IPC wrapper projects a daemon answer from this capture.
    { 'core.chat.toolOutput.read': capture?.toolOutput },
    {
      'core.chat.content.read': admitChatReader('core.chat.content.read'),
      'core.chat.toolOutput.read': admitChatReader('core.chat.toolOutput.read'),
      'core.chat.visual.read': admitChatReader('core.chat.visual.read'),
      'core.chat.directory.list': admitChatReader('core.chat.directory.list'),
      'core.chat.send.receipt': admitChatReader('core.chat.send.receipt'),
    },
  );
}

/** The chat state reads, each answered where the agent host route says. */
export function routeChatStateQueries(
  inProcess: ChatStateQueries,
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
      // CAN-9199: Remote Control search stays refused (Ruling 16:09 Q2).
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

// CAN-9199: the attachment preview route lives in its own module so this one
// stays a thin forwarder; re-exported for its existing importers.
export {
  routeChatAttachmentPreviewQuery,
  type ChatAttachmentPreviewRoute,
  type ChatAttachmentPreviewScreen,
} from './daemon-chat-attachment-preview-route';
