import { CanopyClientError } from '@canopy/core-client';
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

/*
 * CAN-9199 B2-A: the one proven-peer session opener, platform read, route
 * resolver and typed-error rethrow every daemon chat route shares, kept out
 * of the routes so each stays a thin forwarder.
 */

const owner = new AbortController();

/**
 * Electron main's proven-peer daemon session as `clientInstanceId`; every
 * chat route shares this one opener. Loaded on first use: the in-process
 * route never opens a daemon session.
 */
export async function openDaemonChatSession(
  clientInstanceId: string,
  grants: CanopyCallerDescriptor['grants'],
): Promise<ElectronDaemonClient> {
  const { getElectronDaemonConnections, getElectronDaemonFilesContext } =
    await import('./electron-daemon-access');
  const { markUnreachable } = await import('./electron-daemon-connection');
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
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
      owner.signal,
    )
  ).client;
}

/** This host's platform, or null when it cannot be read. */
export function chatHostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/**
 * A chat route over `platforms`: the injected route, else the compiled one,
 * and `in_process` on a platform the map leaves off.
 */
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

/** The dispatcher keeps only operation errors typed: a daemon refusal stays one. */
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

/**
 * The daemon's typed refusal of one read scope (a Workflow Assistant or an
 * unknown worktree), as opposed to a transport failure or lost reply: a
 * search across several scopes skips it and keeps looking.
 */
export const isChatScopeRefusal = (
  error: unknown,
): error is CanopyOperationError =>
  error instanceof CanopyOperationError &&
  SCOPE_REFUSAL_KINDS.has(error.payload.kind);

/** Opens a session by client id and grants; tests inject one. */
export type DaemonChatSessionOpener = (
  clientInstanceId: string,
  grants: CanopyCallerDescriptor['grants'],
) => Promise<Pick<ElectronDaemonClient, 'instruction' | 'query'>>;

/**
 * CAN-9199 CQ-2a: a daemon chat route refuses, before any daemon call, a
 * caller it cannot vouch for (daemon-routable-caller.ts). A remote device
 * stays unbound until a trusted daemon binding carries its pairing.
 */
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

/** CAN-9199 CQ-2a: a routed chat write's caller must be this computer's own. */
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

/**
 * CAN-9199 CQ-2a: a routed chat read's caller must be this computer's own or
 * one of its readers; true when it is this computer's own and holds
 * `core.chat.write` itself, so it may see host paths.
 */
export function assertDaemonChatReader(
  caller: CanopyCallerDescriptor | undefined,
  operation: string,
  // CAN-9199 CQ-2c-0: the queue snapshot's own, exact-id reader rule.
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

/**
 * CAN-9199 CQ-2a: a recovered desktop row keeps its pre-handover
 * `admission:<userMessageId>` id in a window or feature; the daemon queue
 * names it `admission-<userMessageId>`, so every queue command reaches it.
 */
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

/** An operation only the daemon chat host serves, asked in process. */
export function daemonOnly(operation: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Only the daemon chat host serves this operation.',
    details: { reason: 'unserved', operation },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

/**
 * The chat read route's own read-only session (daemon-chat-route.ts opens
 * the same id and grants through openDaemonChatSession). Every
 * routed chat read shares it, so a read adds no daemon connection
 * (CAN-10106) and never rides a write grant.
 */
export const DAEMON_CHAT_READS_CLIENT = 'electron-main:chat-reads';

/**
 * CAN-9199 CQ-2a: a chat route's session, `clientInstanceId` with `grants`
 * for writes, or the shared `electron-main:chat-reads` session holding only
 * `core.chat.read` for a read, so no read rides a write grant.
 */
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

/** The queue row fields that carry this computer's host paths. */
const HOST_QUEUE_ROW_FIELDS = [
  'attachmentPaths',
  'fileReferences',
  'attachmentPromptContexts',
] as const;

/**
 * CAN-9199 CQ-2a: the reader's projection of a routed queue snapshot,
 * enforced here at main's trusted boundary whatever the daemon answered:
 * `hasAttachments` in place of host attachment paths, file references and
 * prompt contexts, as the daemon projects for a non-writer session.
 */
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

/** CAN-9199 CQ-2c-0: a turns-only answer, whatever the daemon sent. */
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
      // CAN-9910 row 35: whether an automation run started the turn.
      ...(automation === true && { automation }),
    }),
  );
  return (
    turns.length > 0
      ? { snapshots: [], runningTurns: turns }
      : { snapshots: [] }
  ) as T;
}

/**
 * Admits a `core.chat.queue.snapshot.get` caller and shapes its request and
 * answer: host paths only for this computer's own writers (CQ-2a), and
 * main's read-only turn reader asks for and keeps only the running turns, so
 * no queued row or host path reaches it (CQ-2c-0).
 */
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
