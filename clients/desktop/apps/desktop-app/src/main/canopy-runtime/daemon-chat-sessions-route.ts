import { randomUUID } from 'node:crypto';
import { CanopyClientError, runAgentHostWrite } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  selectAgentHostRoute,
  type AgentHostRoute,
} from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  TRANSIENT_RETRY_STATE_EVENT_TYPE,
  type ChatActiveSessions,
  type ChatContextUsageBreakdown,
  type ChatUpdatePluginsRequest,
  type ChatUpdatePluginsResponse,
  type TransientRetryStateSnapshotEntry,
} from '@canopy/desktop-shared/types';
import type {
  CoreChatActiveSession,
  CoreChatTransientRetryEntry,
  CanopyInstructionHandlerMap,
  CanopyQueryHandlerMap,
} from '@canopy/protocol/canopy-core';
import {
  assertDaemonChatReader,
  assertDaemonChatWriter,
  daemonChatRouteSession,
  daemonOnly,
  type DaemonChatSessionOpener,
} from './daemon-chat-session';
import { isAgentProviderType } from './agent-provider-type';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * CAN-9199 B2-B: desktop routes for the daemon chat host's live session
 * reads and controls. Under `in_process` (the compiled production rows
 * today) every channel answers in process as before. Under `daemon` each
 * goes to `core-daemon` over Electron main's proven-peer session with no
 * in-process fallback: an unreachable daemon throws typed, a lost reply after
 * dispatch throws `CanopyOutcomeUnknownError`, and a daemon refusal
 * (`execution_uncomposed` until CAN-9909 8-C composes live sessions) stays
 * typed. The channels keep their arguments (Ruling 16:28 R1: no
 * remote-control change, `REMOTE_PROTOCOL_VERSION` stays 32).
 */

export const DAEMON_CHAT_SESSIONS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

export interface ChatSessionsRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  /** The daemon session; tests inject one. */
  readonly session?: () => Promise<
    Pick<ElectronDaemonClient, 'instruction' | 'query'>
  >;
  readonly openSession?: DaemonChatSessionOpener;
}

type Target = { projectId: string; worktreeId: string; chatId: string };

/**
 * CAN-9199 CQ-2a: reads go on the shared read-only chat session, writes on
 * this route's own session; no read rides a write grant.
 */
const daemonSession = (
  options: ChatSessionsRouteOptions,
  read: boolean,
): ReturnType<typeof daemonChatRouteSession> =>
  daemonChatRouteSession(options, 'electron-main:chat-sessions', read);

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function routed(options: ChatSessionsRouteOptions): boolean {
  const platform = (options.platform ?? hostPlatform)();
  return (
    platform !== null &&
    DAEMON_CHAT_SESSIONS_PLATFORMS[platform] &&
    (options.route ?? selectAgentHostRoute)() === 'daemon'
  );
}

const wire = ({
  projectId,
  worktreeId,
  chatId,
}: Target): {
  scope: { workspaceId: string; worktreeId: string };
  chatId: string;
} => ({
  scope: { workspaceId: projectId, worktreeId },
  chatId,
});

/** The session's calls, by operation name (each name is checked below). */
type Client = Record<
  'query' | 'instruction',
  (operation: string, params: unknown, ...rest: unknown[]) => Promise<unknown>
>;
type SessionQuery =
  | 'core.chat.sessions.active.list'
  | 'core.chat.session.contextUsage.get'
  | 'core.chat.transientRetry.snapshot.get';
type SessionInstruction =
  | 'core.chat.session.destroy'
  | 'core.chat.transientRetry.cancel'
  | 'core.chat.update';

/**
 * One operation on the daemon under the daemon route, else null. A write's
 * lost reply after dispatch is an unknown outcome; a client error becomes
 * the typed operation error.
 */
async function viaDaemon<T>(
  operation: SessionQuery | SessionInstruction,
  options: ChatSessionsRouteOptions,
  params: unknown,
  signal?: AbortSignal,
): Promise<T | null> {
  if (!routed(options)) return null;
  const extra = signal ? [{ signal }] : [];
  const read = operation.endsWith('.get') || operation.endsWith('.list');
  try {
    const client = (await daemonSession(options, read)) as Client;
    if (read) return (await client.query(operation, params, ...extra)) as T;
    return (await runAgentHostWrite({
      operation,
      daemon: (attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        return client.instruction(operation, params, ...extra);
      },
    })) as T;
  } catch (error) {
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** `chat:active-sessions` under the daemon route; null in process. */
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

/** `chat:get-context-usage` under the daemon route; null in process. */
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

// A renderer can hydrate without the legacy push ever seeing an active
// patch. Each chat keeps the newest live entry any snapshot read gave it
// until the relay takes it on that chat's next patch or tab removal.
const hydratedRetries = new Map<
  string,
  TransientRetryStateSnapshotEntry['data']
>();
export function takeHydratedRetry(
  key: string,
): TransientRetryStateSnapshotEntry['data'] | undefined {
  const data = hydratedRetries.get(key);
  hydratedRetries.delete(key);
  return data;
}

/**
 * `chat:transient-retry-get-snapshot` under the daemon route; null in
 * process. Daemon-hosted turns' retries live in the daemon's scheduler
 * (CAN-9908), so the renderer hydrates its retry banners from there.
 */
export async function readDaemonChatTransientRetrySnapshot(
  options: ChatSessionsRouteOptions = {},
): Promise<TransientRetryStateSnapshotEntry[] | null> {
  const found = await viaDaemon<{ entries: CoreChatTransientRetryEntry[] }>(
    'core.chat.transientRetry.snapshot.get',
    options,
    {},
  );
  if (!found) return null;
  // Every window reads the same daemon snapshot. A chat's entry is replaced
  // by a newer live state and otherwise kept, so one window's read never
  // drops the shown banner another window still has to clear.
  return found.entries.flatMap(({ projectId, worktreeId, chatId, state }) => {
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
}

/**
 * `chat:transient-retry-cancel` under the daemon route: the daemon ends the
 * chat's retry (`banner-dismiss`). Null in process.
 */
export async function cancelDaemonChatTransientRetry(
  target: Target,
  options: ChatSessionsRouteOptions = {},
): Promise<{ cancelled: boolean } | null> {
  return viaDaemon<{ cancelled: boolean }>(
    'core.chat.transientRetry.cancel',
    options,
    wire(target),
  );
}

/**
 * Stop only a daemon-launched retry. The ordinary banner cancel never
 * includes this arm, even if its IPC argument has extra properties.
 */
export async function stopDaemonChatRetry(
  target: Target & { readonly expectedUserMessageId?: string },
  options: ChatSessionsRouteOptions = {},
): Promise<boolean> {
  const { expectedUserMessageId } = target;
  const reply = await viaDaemon<{ cancelled: boolean }>(
    'core.chat.transientRetry.cancel',
    options,
    {
      ...wire(target),
      stop:
        expectedUserMessageId === undefined ? {} : { expectedUserMessageId },
    },
  );
  return reply?.cancelled === true;
}

/** Returns false when session destruction is routed in process. */
export async function destroyDaemonChatSession(
  target: Target,
  options: ChatSessionsRouteOptions = {},
): Promise<boolean> {
  return (
    (await viaDaemon('core.chat.session.destroy', options, wire(target))) !==
    null
  );
}

/**
 * `chat:update-plugins` under the daemon route; null in process. The daemon
 * applies a plugin change only through its live session port, so the
 * request's Codex thread and default-tombstone work stays with Electron
 * main's body and is refused typed here.
 */
export async function updateDaemonChatPlugins(
  request: ChatUpdatePluginsRequest,
  options: ChatSessionsRouteOptions = {},
): Promise<ChatUpdatePluginsResponse | null> {
  if (!routed(options)) return null;
  const { projectId, worktreeId, chatId, pluginSelections, ...rest } = request;
  const { deferredToolsAllowed, ...unsupported } = rest;
  if (Object.keys(unsupported).length > 0)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Daemon chats do not serve these fields.',
      details: { reason: 'unserved', unsupported: Object.keys(unsupported) },
      retry: { kind: 'never' },
    });
  const patch = {
    pluginSelections,
    ...(deferredToolsAllowed !== undefined && { deferredToolsAllowed }),
  };
  const commandId = `plugins-${randomUUID()}`;
  const result = await viaDaemon<{ outcome: string; reason?: string }>(
    'core.chat.update',
    options,
    {
      projectId,
      worktreeId,
      commandId,
      action: { type: 'chat.patch_tab_settings', tabId: chatId, patch },
      _meta: { idempotencyKey: commandId },
    },
  );
  if (
    result &&
    result.outcome !== 'applied' &&
    result.outcome !== 'already_applied'
  )
    throw new Error(result.reason ?? 'The chat plugins were not saved.');
  return patch;
}

type Queries = CanopyQueryHandlerMap<CanopyHandlerContext>;
type Instructions = CanopyInstructionHandlerMap<CanopyHandlerContext>;

/**
 * The desktop owners of the B2-B operations: each forwards to the daemon
 * under the daemon route; in process its channel answers from Electron
 * main, so the operation itself is not served.
 */
export function routeChatSessionOperations(
  options: ChatSessionsRouteOptions = {},
): {
  queries: Pick<Queries, SessionQuery>;
  instructions: Pick<
    Instructions,
    Exclude<SessionInstruction, 'core.chat.update'>
  >;
} {
  const forward =
    (operation: SessionQuery | SessionInstruction) =>
    async (params: unknown, context: CanopyHandlerContext): Promise<never> => {
      if (!routed(options)) throw daemonOnly(operation);
      // CAN-9199 CQ-2a: this computer's callers only, before any daemon call.
      if (operation.endsWith('.get') || operation.endsWith('.list'))
        assertDaemonChatReader(context.caller, operation);
      else assertDaemonChatWriter(context.caller, operation);
      return (await viaDaemon(
        operation,
        options,
        params,
        context.signal,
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
      'core.chat.transientRetry.cancel': forward(
        'core.chat.transientRetry.cancel',
      ),
    },
  };
}
