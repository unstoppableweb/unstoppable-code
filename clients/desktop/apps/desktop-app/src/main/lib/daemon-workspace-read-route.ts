import { createHash } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  CanopyQueryHandlerMap,
  CanopyQueryParams,
  CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { isW5DaemonFlipCompiled } from './w5-flip-gate';

/**
 * Electron main's canonical workspace list and get on the daemon (CAN-8809).
 * Where the compiled storage rows hand W5 to the daemon, it serves the same
 * reads (CAN-8350), so on a selected host main asks it on its own workspace
 * read session. A call made inside a legacy projection reads in process: the
 * sidebar and workspace config IPC channels rebuild their answers from
 * captures only main's adapter makes. A listing stays on the host that
 * opened it: a cursor the daemon issued resumes on the daemon, any other in
 * process. A host that isn't selected, a daemon latched or found unreachable
 * (its host setup included), a session that closes under the read, or a read
 * refused for a lapsed lease, reads in process; a daemon cursor that can no
 * longer resume answers the expired-cursor refusal. Any other refusal is the
 * answer. Each of main's callers reads under its own daemon identity, so the
 * daemon keeps listings, their quota and their cursors per caller, as main's
 * own snapshot store does. A scope naming main's authority reaches the daemon
 * naming the daemon's; one naming any other authority reads in process, where
 * main refuses it as before. Only main's own renderer window caller reads on
 * the daemon: a remote device's bridge, an agent action or any other caller
 * reads in process under main's own scoping, cursor resumes included.
 */

/** Which hosts read workspaces from the daemon. Windows stays in process. */
export const DAEMON_WORKSPACE_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: false,
};

/** The most daemon-issued cursors remembered; older ones resume in process. */
const DAEMON_CURSOR_LIMIT = 256;

/** The most per-caller daemon read sessions kept open; the oldest closes. */
const DAEMON_CALLER_SESSION_LIMIT = 16;

const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a selected host, W5 on the daemon, the daemon not latched. */
export function selectDaemonWorkspaceRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_WORKSPACE_READ_PLATFORMS[platform] === true &&
    isW5DaemonFlipCompiled() &&
    !getElectronDaemonHealth().isLatched()
  );
}

const owner = new AbortController();
const daemonCursors = new Set<string>();
const callerOwners = new Map<string, AbortController>();

/** Remembers a daemon cursor, or refreshes one: a cursor can be replayed. */
function rememberCursor(cursor: string | null | undefined): void {
  if (!cursor) return;
  daemonCursors.delete(cursor);
  daemonCursors.add(cursor);
  if (daemonCursors.size <= DAEMON_CURSOR_LIMIT) return;
  const oldest = daemonCursors.values().next().value;
  if (oldest !== undefined) daemonCursors.delete(oldest);
}

type WorkspaceReadOperation = 'core.workspace.list' | 'core.workspace.get';

type DaemonSession = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>['client'];

/**
 * The daemon read identity of one of main's callers. The daemon keys listing
 * ownership and quota by the session's caller, so each caller gets its own.
 */
function daemonClientInstanceId(
  caller: CanopyCallerDescriptor | undefined,
): string {
  const key = JSON.stringify(
    caller
      ? [
          caller.principalId,
          caller.authorityId,
          caller.interfaceKind,
          caller.clientInstanceId,
        ]
      : null,
  );
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return `electron-main:workspace-reads:${digest}`;
}

/** The session owner for one daemon identity; the oldest beyond the limit closes. */
function sessionOwner(clientInstanceId: string): AbortSignal {
  const existing = callerOwners.get(clientInstanceId);
  callerOwners.delete(clientInstanceId);
  const controller = existing ?? new AbortController();
  callerOwners.set(clientInstanceId, controller);
  if (callerOwners.size > DAEMON_CALLER_SESSION_LIMIT) {
    const oldest = callerOwners.entries().next().value;
    if (oldest) {
      callerOwners.delete(oldest[0]);
      oldest[1].abort();
    }
  }
  return controller.signal;
}

/** Sends one read on a daemon session, given the daemon's own authority. */
type DaemonSend<Result> = (
  session: DaemonSession,
  daemonAuthorityId: string,
) => Promise<Result>;

async function queryOnSession<Result>(
  readCaller: CanopyCallerDescriptor | undefined,
  send: DaemonSend<Result>,
): Promise<Result> {
  getElectronDaemonHealth().setConsumerEnabled('workspace_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const clientInstanceId = daemonClientInstanceId(readCaller);
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.workspace.read'],
  };
  const ownerSignal = sessionOwner(clientInstanceId);
  let session: DaemonSession;
  try {
    session = (await getElectronDaemonConnections().get(caller, ownerSignal))
      .client;
  } catch (error) {
    // Evicted while its session was still opening: lost, like a close.
    throw ownerSignal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
  try {
    return await send(session, authorityId);
  } catch (error) {
    // A session closed under the read, its own eviction included, is lost.
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

/** A lapsed lease, which no workspace read answers on its own. */
function isLeaseRefusal(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === LEASE_REQUIRED_MESSAGE
  );
}

function expiredCursor(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      'This list cursor has expired. Restart the listing without a cursor.',
    retry: { kind: 'never' },
  });
}

/**
 * Main checks a scope against its own authority and the daemon against its
 * own, so a scope naming main's authority is sent naming the daemon's.
 */
function withDaemonAuthority<
  Params extends
    | CanopyQueryParams<'core.workspace.list'>
    | CanopyQueryParams<'core.workspace.get'>,
>(params: Params, daemonAuthorityId: string): Params {
  if (params.scope?.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID) return params;
  return {
    ...params,
    scope: { ...params.scope, authorityId: daemonAuthorityId },
  };
}

/** A scope naming another authority, which main itself refuses. */
function namesOtherAuthority(
  params:
    | CanopyQueryParams<'core.workspace.list'>
    | CanopyQueryParams<'core.workspace.get'>,
): boolean {
  const authorityId = params.scope?.authorityId;
  return (
    authorityId !== undefined && authorityId !== LOCAL_DESKTOP_AUTHORITY_ID
  );
}

/** One read on the daemon; `null` when it must read in process instead. */
async function onDaemon<Result>(
  caller: CanopyCallerDescriptor | undefined,
  send: DaemonSend<Result>,
): Promise<Result | null> {
  try {
    return await queryOnSession(caller, send);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('workspace_reads', reason);
      return null;
    }
    if (isLeaseRefusal(error)) return null;
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** A workspace list: the daemon's answer where selected, else `inProcess`. */
export async function readWorkspaceListInDaemon(
  params: CanopyQueryParams<'core.workspace.list'>,
  caller: CanopyCallerDescriptor | undefined,
  inLegacyProjection: boolean,
  inProcess: () => Promise<CanopyQueryResult<'core.workspace.list'>>,
): Promise<CanopyQueryResult<'core.workspace.list'>> {
  // Another authority's scope is refused by main exactly as it always was.
  if (
    inLegacyProjection ||
    namesOtherAuthority(params) ||
    !isDaemonRoutableCaller(caller)
  )
    return inProcess();
  if (params.cursor !== undefined) {
    if (!daemonCursors.has(params.cursor)) return inProcess();
    // Kept, not consumed: a page can be requested again, as in process.
    rememberCursor(params.cursor);
    // The daemon pinned this listing; main has no page to resume.
    if (!selectDaemonWorkspaceRead()) throw expiredCursor();
    const page = await onDaemon(caller, (session, authorityId) =>
      session.query(
        'core.workspace.list',
        withDaemonAuthority(params, authorityId),
      ),
    );
    if (page === null) throw expiredCursor();
    rememberCursor(page.nextCursor);
    return page;
  }
  if (!selectDaemonWorkspaceRead()) return inProcess();
  const page = await onDaemon(caller, (session, authorityId) =>
    session.query(
      'core.workspace.list',
      withDaemonAuthority(params, authorityId),
    ),
  );
  if (page === null) return inProcess();
  rememberCursor(page.nextCursor);
  return page;
}

/** A workspace get: the daemon's answer where selected, else `inProcess`. */
export async function readWorkspaceGetInDaemon(
  params: CanopyQueryParams<'core.workspace.get'>,
  caller: CanopyCallerDescriptor | undefined,
  inLegacyProjection: boolean,
  inProcess: () => Promise<CanopyQueryResult<'core.workspace.get'>>,
): Promise<CanopyQueryResult<'core.workspace.get'>> {
  if (
    inLegacyProjection ||
    namesOtherAuthority(params) ||
    !isDaemonRoutableCaller(caller) ||
    !selectDaemonWorkspaceRead()
  )
    return inProcess();
  return (
    (await onDaemon(caller, (session, authorityId) =>
      session.query(
        'core.workspace.get',
        withDaemonAuthority(params, authorityId),
      ),
    )) ?? inProcess()
  );
}

type WorkspaceReadHandlers<Context> = Pick<
  CanopyQueryHandlerMap<Context>,
  WorkspaceReadOperation
>;

/**
 * The workspace adapter's list and get routed to the daemon where selected.
 * `inLegacyProjection` says whether the current call runs inside a legacy
 * projection, which always reads in process.
 */
export function daemonWorkspaceReads<
  Context extends { readonly caller?: CanopyCallerDescriptor } | undefined,
>(
  handlers: WorkspaceReadHandlers<Context>,
  inLegacyProjection: () => boolean,
): WorkspaceReadHandlers<Context> {
  const list = handlers['core.workspace.list'];
  const get = handlers['core.workspace.get'];
  return {
    'core.workspace.list': async (params, context) =>
      readWorkspaceListInDaemon(
        params,
        context?.caller,
        inLegacyProjection(),
        async () => list(params, context),
      ),
    'core.workspace.get': async (params, context) =>
      readWorkspaceGetInDaemon(
        params,
        context?.caller,
        inLegacyProjection(),
        async () => get(params, context),
      ),
  };
}

/** Tests only: forget every daemon-issued cursor and per-caller session. */
export function resetDaemonWorkspaceCursorsForTests(): void {
  daemonCursors.clear();
  for (const controller of callerOwners.values()) controller.abort();
  callerOwners.clear();
}
