import { CanopyClientError, runAgentHostWrite } from '@canopy/core-client';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  TRANSIENT_RETRY_STATE_EVENT_TYPE,
  type ChatActiveSessions,
  type ChatContextUsageBreakdown,
  type ChatUpdatePluginsRequest,
  type ChatUpdatePluginsResponse,
  type TransientRetryStateSnapshotEntry,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_SCOPE_GRANTS,
  CORE_CHAT_TRANSIENT_RETRY_CANCEL_RESUME_REVISION,
  type CoreChatActiveSession,
  type CoreChatTransientRetryEntry,
  type CanopyInstructionHandlerMap,
  type CanopyInstructionResult,
  type CanopyQueryHandlerMap,
} from '@canopy/protocol/canopy-core';
import {
  assertDaemonChatReader,
  assertDaemonChatWriter,
  daemonChatRouteSession,
  daemonOnly,
} from './daemon-chat-session';
import { isAgentProviderType } from './agent-provider-type';
import { mainHostedRetries } from './main-hosted-retries';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { routeChatTabsAdhocMigrate } from './daemon-chat-adhoc-migrate-route';
import {
  appendInstructionOnDaemon,
  type AppendedChatInstruction,
} from './daemon-chat-instruction-append';
import { savePluginsOnDaemon } from './daemon-chat-plugin-save';
import { routeChatWorktreeFork } from './worktree-fork-owner';
import {
  pairedTaskOpen,
  PairedChatRefusedError,
} from '../remote-control/host/paired-chat-access';
import {
  type Target,
  type ChatSessionsRouteOptions,
  type DaemonChatCallLimit,
  hostPlatform,
  wire,
  type Client,
  type SessionQuery,
  type SessionInstruction,
  hydratedRetries,
  type StoppedDaemonChatTurn,
} from './sessions-route-support';

export { takeHydratedRetry } from './sessions-route-support';
export type {
  ChatSessionsRouteOptions,
  DaemonChatCallLimit,
  StoppedDaemonChatTurn,
} from './sessions-route-support';

export const DAEMON_CHAT_SESSIONS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

const daemonSession = (
  options: ChatSessionsRouteOptions,
  read: boolean,
): ReturnType<typeof daemonChatRouteSession> =>
  daemonChatRouteSession(options, 'electron-main:chat-sessions', read);

const RETRY_OPERATIONS: ReadonlySet<string> = new Set([
  'core.chat.transientRetry.snapshot.get',
  'core.chat.transientRetry.cancel',
]);

const retrySession = (
  options: ChatSessionsRouteOptions,
): ReturnType<typeof daemonChatRouteSession> =>
  daemonChatRouteSession(options, 'electron-main:chat-retries', false, [
    'core.chat.read',
    'core.chat.write',
    CORE_CHAT_SCOPE_GRANTS.host,
  ]);

function routed(options: ChatSessionsRouteOptions): boolean {
  const platform = (options.platform ?? hostPlatform)();
  return (
    platform !== null &&
    DAEMON_CHAT_SESSIONS_PLATFORMS[platform] &&
    (options.route ?? selectAgentHostRoute)() === 'daemon'
  );
}

async function viaDaemon<T>(
  operation: SessionQuery | SessionInstruction,
  options: ChatSessionsRouteOptions,
  params: unknown,
  limit?: Pick<DaemonChatCallLimit, 'signal'> & Partial<DaemonChatCallLimit>,
  paramsAt?: (revision: number) => unknown,
  forApp = true,
): Promise<T | null> {
  if (!routed(options)) return null;
  const extra = limit
    ? [
        {
          signal: limit.signal,
          ...(limit.deadlineAt !== undefined && {
            metadata: { deadlineAt: limit.deadlineAt },
          }),
        },
      ]
    : [];
  const read = operation.endsWith('.get') || operation.endsWith('.list');
  try {
    const client = (await (forApp && RETRY_OPERATIONS.has(operation)
      ? retrySession(options)
      : daemonSession(options, read))) as Client;
    const sent = paramsAt
      ? paramsAt(client.manifest?.schemaRevisions?.get(operation) ?? 1)
      : params;
    if (read) return (await client.query(operation, sent, ...extra)) as T;
    return (await runAgentHostWrite({
      operation,
      daemon: (attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        return client.instruction(operation, sent, ...extra);
      },
    })) as T;
  } catch (error) {
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export async function readDaemonChatActiveSessions(
  scope: { projectId: string; worktreeId: string },
  options: ChatSessionsRouteOptions = {},
): Promise<ChatActiveSessions | null> {
  const found = await viaDaemon<{
    activeChatIds: string[];
    sessions: CoreChatActiveSession[];
  }>('core.chat.sessions.active.list', options, {
    scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
  });
  return (
    found && {
      activeChatIds: found.activeChatIds,
      sessions: found.sessions.map(
        (session) =>
          ({
            createdAt: 0,
            lastActivityAt: 0,
            turnCount: 0,
            pendingMessageCount: 0,
            ...session,
            ...scope,
          }) as NonNullable<ChatActiveSessions['sessions']>[number],
      ),
    }
  );
}

export async function readDaemonChatSessionContextUsage(
  target: Target,
  options: ChatSessionsRouteOptions = {},
): Promise<{ usage: ChatContextUsageBreakdown | null } | null> {
  return viaDaemon<{ usage: ChatContextUsageBreakdown | null }>(
    'core.chat.session.contextUsage.get',
    options,
    wire(target),
  );
}

export async function readDaemonChatTransientRetrySnapshot(
  options: ChatSessionsRouteOptions = {},
): Promise<TransientRetryStateSnapshotEntry[] | null> {
  const found = await viaDaemon<{ entries: CoreChatTransientRetryEntry[] }>(
    'core.chat.transientRetry.snapshot.get',
    options,
    {},
  );
  if (!found) return null;
  const onDaemon = found.entries.flatMap((entry) => {
    const { projectId, worktreeId, chatId, state } = entry;
    const { provider } = state;
    if (!isAgentProviderType(provider)) return [];
    const data: TransientRetryStateSnapshotEntry['data'] = {
      type: TRANSIENT_RETRY_STATE_EVENT_TYPE,
      ...state,
      provider,
    };
    if (data.active)
      hydratedRetries.set(
        JSON.stringify([projectId, worktreeId, chatId]),
        data,
      );
    return [{ projectId, worktreeId, chatId, data }];
  });
  return [...onDaemon, ...(mainHostedRetries()?.snapshot() ?? [])];
}

async function besideRetryInMain<T>(
  ended: boolean,
  onDaemon: () => Promise<T>,
  answer: (reply?: T) => T,
): Promise<T> {
  if (!ended) return onDaemon();
  try {
    return answer(await onDaemon());
  } catch (error) {
    logMainProcessWarn('[chat-retry] The daemon retry cancel failed', error);
    return answer();
  }
}

export async function cancelDaemonChatTransientRetry(
  target: Target,
  options: ChatSessionsRouteOptions = {},
  limit?: DaemonChatCallLimit,
): Promise<{ cancelled: boolean } | null> {
  const ended =
    routed(options) &&
    mainHostedRetries()?.end(target, 'banner-dismiss') === true;
  return besideRetryInMain<{ cancelled: boolean } | null>(
    ended,
    () =>
      viaDaemon(
        'core.chat.transientRetry.cancel',
        options,
        wire(target),
        limit,
      ),
    () => ({ cancelled: true }),
  );
}

export async function stopDaemonChatRetry(
  target: Target & { readonly expectedUserMessageId?: string },
  options: ChatSessionsRouteOptions = {},
  limit?: DaemonChatCallLimit,
): Promise<StoppedDaemonChatTurn> {
  const { expectedUserMessageId } = target;
  const ended =
    routed(options) &&
    mainHostedRetries()?.end(target, 'stop', expectedUserMessageId) === true;
  return besideRetryInMain<StoppedDaemonChatTurn>(
    ended,
    () => stopRetryOnDaemon(target, options, limit),
    (reply) => reply || true,
  );
}

async function stopRetryOnDaemon(
  target: Target & { readonly expectedUserMessageId?: string },
  options: ChatSessionsRouteOptions,
  limit: DaemonChatCallLimit | undefined,
): Promise<StoppedDaemonChatTurn> {
  const { expectedUserMessageId } = target;
  const params = {
    ...wire(target),
    stop: expectedUserMessageId === undefined ? {} : { expectedUserMessageId },
  };
  const reply = await viaDaemon<{
    cancelled: boolean;
    resumableTurn?: { userMessageId: string };
  }>('core.chat.transientRetry.cancel', options, params, limit, (advertised) =>
    advertised >= CORE_CHAT_TRANSIENT_RETRY_CANCEL_RESUME_REVISION
      ? {
          ...params,
          revision: CORE_CHAT_TRANSIENT_RETRY_CANCEL_RESUME_REVISION,
        }
      : params,
  );
  if (reply?.cancelled !== true) return false;
  return reply.resumableTurn ? { resumableTurn: reply.resumableTurn } : true;
}

export async function destroyDaemonChatSession(
  target: Target,
  options: ChatSessionsRouteOptions = {},
): Promise<boolean> {
  return (
    (await viaDaemon('core.chat.session.destroy', options, wire(target))) !==
    null
  );
}

export async function updateDaemonChatPlugins(
  request: ChatUpdatePluginsRequest,
  options: ChatSessionsRouteOptions = {},
): Promise<ChatUpdatePluginsResponse | null> {
  if ((options.remote || options.canCommitSettings) && !pairedTaskOpen(request))
    throw new PairedChatRefusedError();
  if (!routed(options)) return null;
  return savePluginsOnDaemon(request, options, (params) =>
    viaDaemon('core.chat.update', options, params),
  );
}

export async function appendDaemonChatInstruction(
  target: Target,
  instruction: AppendedChatInstruction,
  options: ChatSessionsRouteOptions = {},
): Promise<void> {
  const { canCommitSettings } = options;
  if (canCommitSettings && !pairedTaskOpen(target))
    throw new PairedChatRefusedError();
  await appendInstructionOnDaemon(
    target,
    instruction,
    canCommitSettings,
    async (params) => {
      const reply = await viaDaemon<
        CanopyInstructionResult<'core.chat.update'>
      >('core.chat.update', options, params);
      if (!reply) throw daemonOnly('core.chat.update');
      return reply;
    },
  );
}

type Queries = CanopyQueryHandlerMap<CanopyHandlerContext>;
type Instructions = CanopyInstructionHandlerMap<CanopyHandlerContext>;

interface RetryCancelParams {
  readonly scope: { readonly workspaceId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly stop?: { readonly expectedUserMessageId?: string };
}

export function routeChatSessionOperations(
  options: ChatSessionsRouteOptions = {},
): {
  queries: Pick<Queries, SessionQuery>;
  instructions: Pick<
    Instructions,
    | Exclude<SessionInstruction, 'core.chat.update'>
    | 'core.chat.tabs.adhocMigrate'
    | 'core.chat.tabs.forkWorktree'
  >;
} {
  const tabsRouteOptions = {
    ...(options.route ? { route: options.route } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.session ? { session: options.session } : {}),
  };
  const forward =
    (operation: SessionQuery | SessionInstruction) =>
    async (params: unknown, context: CanopyHandlerContext): Promise<never> => {
      if (!routed(options)) throw daemonOnly(operation);
      let forApp = true;
      if (operation.endsWith('.get') || operation.endsWith('.list'))
        forApp = assertDaemonChatReader(context.caller, operation);
      else assertDaemonChatWriter(context.caller, operation);
      return (await viaDaemon(
        operation,
        options,
        params,
        { signal: context.signal },
        undefined,
        forApp,
      )) as never;
    };
  const cancelRetry = async (
    params: unknown,
    context: CanopyHandlerContext,
  ): Promise<never> => {
    if (!routed(options)) throw daemonOnly('core.chat.transientRetry.cancel');
    assertDaemonChatWriter(context.caller, 'core.chat.transientRetry.cancel');
    const { scope, chatId, stop } = params as RetryCancelParams;
    const ended =
      mainHostedRetries()?.end(
        {
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId,
        },
        stop ? 'stop' : 'banner-dismiss',
        stop?.expectedUserMessageId,
      ) === true;
    return (await besideRetryInMain<object>(
      ended,
      () => forward('core.chat.transientRetry.cancel')(params, context),
      (reply) => ({ ...reply, cancelled: true }),
    )) as never;
  };
  return {
    queries: {
      'core.chat.sessions.active.list': forward(
        'core.chat.sessions.active.list',
      ),
      'core.chat.session.contextUsage.get': forward(
        'core.chat.session.contextUsage.get',
      ),
      'core.chat.transientRetry.snapshot.get': forward(
        'core.chat.transientRetry.snapshot.get',
      ),
    },
    instructions: {
      'core.chat.session.destroy': forward('core.chat.session.destroy'),
      'core.chat.transientRetry.cancel': cancelRetry,
      'core.chat.tabs.adhocMigrate':
        routeChatTabsAdhocMigrate(tabsRouteOptions),
      'core.chat.tabs.forkWorktree': routeChatWorktreeFork(tabsRouteOptions),
    },
  };
}
