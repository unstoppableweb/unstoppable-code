import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  selectAgentHostRoute,
  type AgentHostRoute,
} from '@canopy/desktop-shared/node/agent-host-route/selector';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import {
  isDaemonChatRouteReadCaller,
  isDaemonQueueSnapshotReader,
  isDaemonRoutableChatWriteCaller,
  isMainQueueTurnReader,
} from './daemon-routable-caller';
import type { ElectronDaemonClient } from './electron-daemon-host';

const owner = new AbortController();

export async function openDaemonChatSession(
  clientInstanceId: string,
  grants: CanopyCallerDescriptor['grants'],
  lifetime: AbortSignal = owner.signal,
): Promise<ElectronDaemonClient> {
  const { getElectronDaemonConnections, getElectronDaemonFilesContext } =
    await import('./electron-daemon-access');
  const { markUnreachable } = await import('./electron-daemon-connection');
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  return (
    await getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId,
        authorityId,
        interfaceKind: 'desktop',
        grants,
      },
      lifetime,
    )
  ).client;
}

export async function openChatCopySession<T>(
  open: () => Promise<T>,
): Promise<T> {
  try {
    return await open();
  } catch (error) {
    throw toCanopyClientError(error);
  }
}

export function chatHostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function resolveDaemonChatRoute(
  platforms: Readonly<Record<PlatformOperatingSystem, boolean>>,
  options: {
    readonly route?: () => AgentHostRoute;
    readonly platform?: () => PlatformOperatingSystem | null;
  } = {},
): () => AgentHostRoute {
  const select = options.route ?? selectAgentHostRoute;
  const readPlatform = options.platform ?? chatHostPlatform;
  return (): AgentHostRoute => {
    const platform = readPlatform();
    return platform !== null && platforms[platform] === true
      ? select()
      : 'in_process';
  };
}

export function typedChatDaemonError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

const SCOPE_REFUSAL_KINDS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'permission_denied',
  'capability_unavailable',
  'not_found',
]);

export const isChatScopeRefusal = (
  error: unknown,
): error is CanopyOperationError =>
  error instanceof CanopyOperationError &&
  SCOPE_REFUSAL_KINDS.has(error.payload.kind);

export type DaemonChatSessionOpener = (
  clientInstanceId: string,
  grants: CanopyCallerDescriptor['grants'],
) => Promise<Pick<ElectronDaemonClient, 'instruction' | 'query'>>;

function assertDaemonChatCaller(
  allowed: boolean,
  caller: CanopyCallerDescriptor | undefined,
  operation: string,
): void {
  if (allowed) return;
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This caller cannot use the daemon chat host.',
    details: {
      reason:
        caller && remoteBridgeOfCaller(caller)
          ? 'remote_authorization_unbound'
          : 'caller_unbound',
      operation,
    },
    retry: { kind: 'never' },
  });
}

export function assertDaemonChatWriter(
  caller: CanopyCallerDescriptor | undefined,
  operation: string,
): void {
  assertDaemonChatCaller(
    isDaemonRoutableChatWriteCaller(caller),
    caller,
    operation,
  );
}

export function assertDaemonChatReader(
  caller: CanopyCallerDescriptor | undefined,
  operation: string,
  allowed: (
    caller: CanopyCallerDescriptor | undefined,
  ) => boolean = isDaemonChatRouteReadCaller,
): boolean {
  assertDaemonChatCaller(allowed(caller), caller, operation);
  const writer: boolean = isDaemonRoutableChatWriteCaller(caller);
  return writer && caller?.grants.includes('core.chat.write') === true;
}

const daemonQueueEntryId = (entryId: string): string =>
  entryId.startsWith('admission:')
    ? `admission-${entryId.slice('admission:'.length)}`
    : entryId;

export function withDaemonQueueEntryIds<P>(params: P): P {
  const { entryId, mutation } = params as {
    entryId?: unknown;
    mutation?: { kind?: unknown; beforeEntryId?: unknown };
  };
  if (typeof entryId !== 'string') return params;
  return {
    ...params,
    entryId: daemonQueueEntryId(entryId),
    ...(mutation?.kind === 'move' &&
      typeof mutation.beforeEntryId === 'string' && {
        mutation: {
          ...mutation,
          beforeEntryId: daemonQueueEntryId(mutation.beforeEntryId),
        },
      }),
  };
}

export function daemonOnly(operation: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Only the daemon chat host serves this operation.',
    details: { reason: 'unserved', operation },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

export const DAEMON_CHAT_READS_CLIENT = 'electron-main:chat-reads';

export function daemonChatRouteSession(
  options: {
    readonly session?: () => Promise<
      Pick<ElectronDaemonClient, 'instruction' | 'query'>
    >;
    readonly openSession?: DaemonChatSessionOpener;
  },
  clientInstanceId: string,
  read: boolean,
  grants: CanopyCallerDescriptor['grants'] = [
    'core.chat.read',
    'core.chat.write',
  ],
): Promise<Pick<ElectronDaemonClient, 'instruction' | 'query'>> {
  return (
    options.session?.() ??
    (options.openSession ?? openDaemonChatSession)(
      read ? DAEMON_CHAT_READS_CLIENT : clientInstanceId,
      read ? ['core.chat.read'] : grants,
    )
  );
}

const HOST_QUEUE_ROW_FIELDS = [
  'files',
  'attachmentPaths',
  'fileReferences',
  'attachmentPromptContexts',
] as const;

export function readerQueueSnapshots<T>(result: T): T {
  const { snapshots } = result as {
    snapshots?: { queue?: Record<string, unknown>[] }[];
  };
  if (!Array.isArray(snapshots)) return result;
  return {
    ...result,
    snapshots: snapshots.map((snapshot) => ({
      ...snapshot,
      queue: (snapshot.queue ?? []).map((row) => {
        const kept: Record<string, unknown> = { ...row };
        let hasAttachments = kept.hasAttachments === true;
        for (const field of HOST_QUEUE_ROW_FIELDS) {
          const value = kept[field];
          if (Array.isArray(value) && value.length > 0) hasAttachments = true;
          delete kept[field];
        }
        delete kept.hasAttachments;
        return hasAttachments ? { ...kept, hasAttachments: true } : kept;
      }),
    })),
  };
}

function runningTurnsOnly<T>(result: T): T {
  const { runningTurns } = result as {
    runningTurns?: {
      chatId: string;
      userMessageId: string;
      automation?: unknown;
    }[];
  };
  const turns = (runningTurns ?? []).map(
    ({ chatId, userMessageId, automation }) => ({
      chatId,
      userMessageId,
      ...(automation === true && { automation }),
    }),
  );
  return (
    turns.length > 0
      ? { snapshots: [], runningTurns: turns }
      : { snapshots: [] }
  ) as T;
}

export function daemonQueueSnapshotReader(
  caller: CanopyCallerDescriptor | undefined,
  operation: string,
): {
  readonly params: <P extends object>(params: P) => P;
  readonly answer: <R>(result: R) => R;
} {
  const writer = assertDaemonChatReader(
    caller,
    operation,
    isDaemonQueueSnapshotReader,
  );
  const turnsOnly = !writer && isMainQueueTurnReader(caller);
  return {
    params: (params) =>
      turnsOnly ? { ...params, runningTurnsOnly: true } : params,
    answer: (result) => {
      if (turnsOnly) return runningTurnsOnly(result);
      return writer ? result : readerQueueSnapshots(result);
    },
  };
}
