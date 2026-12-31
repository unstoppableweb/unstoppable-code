import { createHash } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  CanopyQueryHandlerMap,
  CanopyQueryParams,
  CanopyQueryResult,
  CoreWorkspaceDriftSummaryGetParams,
  CoreWorkspaceDriftSummaryGetResult,
  CoworkFolderStatus,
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
// The shared `unavailable` (retry same_request) refusal of a fail-closed read.
import { daemonWorktreeReadUnavailable } from '../canopy-runtime/electron-daemon-worktree-access';
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { isW5DaemonFlipCompiled } from './w5-flip-gate';

/**
 * Electron main's canonical workspace list and get on the daemon (CAN-8809).
 * Where the compiled storage rows hand W5 to the daemon, it serves the same
 * reads (CAN-8350), so on a selected host main asks it on its own workspace
 * read session. A call made inside a legacy projection reads in process: the
 * sidebar and workspace config IPC channels rebuild their answers from
 * captures only main's adapter makes. Selection is fixed for the life of
 * the process, so a listing never changes host: a window's cursor always
 * resumes on the daemon, which refuses one it did not issue as expired,
 * exactly as main's own snapshot store does. A host that isn't selected
 * reads in process; a daemon outage refuses (below). Any other refusal is the
 * answer. Each of main's callers reads under its own daemon identity, so the
 * daemon keeps listings, their quota and their cursors per caller, as main's
 * own snapshot store does. A scope naming main's authority reaches the daemon
 * naming the daemon's; one naming any other authority reads in process, where
 * main refuses it as before. Only main's own renderer window caller reads on
 * the daemon: a remote device's bridge, an agent action or any other caller
 * reads in process under main's own scoping, cursor resumes included.
 *
 * Only this computer's own windows reach the daemon here, so on a daemon
 * outage they fail closed (CAN-9913 PR 7.11n, Ruling 17:00 option b): a
 * latched daemon, one found unreachable (its host setup included), a session
 * that closes under the read and a lapsed lease refuse as `unavailable`
 * (retry `same_request`), and nothing is read in process. A cursor the daemon
 * issued stays valid through that refusal. A host that isn't selected (no
 * selected platform, or W5 not compiled for the daemon) still reads in
 * process, as does every caller the route never sends.
 */

/** Which hosts read workspaces from the daemon. macOS, Linux and Windows. */
export const DAEMON_WORKSPACE_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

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

/** Reads only local state: a selected host and W5 on the daemon. */
export function selectDaemonWorkspaceRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_WORKSPACE_READ_PLATFORMS[platform] === true &&
    isW5DaemonFlipCompiled()
  );
}

const owner = new AbortController();
const callerOwners = new Map<string, AbortController>();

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

/**
 * One read on the daemon. A latched daemon, an unreachable one, a session
 * lost under the read and a lapsed lease refuse as `unavailable`.
 */
async function onDaemon<Result>(
  caller: CanopyCallerDescriptor | undefined,
  send: DaemonSend<Result>,
): Promise<Result> {
  if (getElectronDaemonHealth().isLatched())
    throw daemonWorktreeReadUnavailable();
  try {
    return await queryOnSession(caller, send);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('workspace_reads', reason);
      throw daemonWorktreeReadUnavailable();
    }
    if (isLeaseRefusal(error)) throw daemonWorktreeReadUnavailable();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/**
 * A workspace read: the daemon's answer where selected, else `inProcess`. A
 * selected read refuses as `unavailable` on a daemon outage.
 */
function readInDaemon<Result>(
  operation: WorkspaceReadOperation,
  params:
    | CanopyQueryParams<'core.workspace.list'>
    | CanopyQueryParams<'core.workspace.get'>,
  caller: CanopyCallerDescriptor | undefined,
  inLegacyProjection: boolean,
  inProcess: () => Promise<Result>,
): Promise<Result> {
  // Another authority's scope is refused by main exactly as it always was.
  if (
    inLegacyProjection ||
    namesOtherAuthority(params) ||
    !isDaemonRoutableCaller(caller) ||
    !selectDaemonWorkspaceRead()
  )
    return inProcess();
  return onDaemon(
    caller,
    (session, authorityId) =>
      // Each operation is sent with its own params and answers its own result.
      session.query(
        operation,
        withDaemonAuthority(params, authorityId) as never,
      ) as Promise<never>,
  );
}

/** A workspace list: the daemon's answer where selected, else `inProcess`. */
export function readWorkspaceListInDaemon(
  params: CanopyQueryParams<'core.workspace.list'>,
  caller: CanopyCallerDescriptor | undefined,
  inLegacyProjection: boolean,
  inProcess: () => Promise<CanopyQueryResult<'core.workspace.list'>>,
): Promise<CanopyQueryResult<'core.workspace.list'>> {
  return readInDaemon(
    'core.workspace.list',
    params,
    caller,
    inLegacyProjection,
    inProcess,
  );
}

/** A workspace get: the daemon's answer where selected, else `inProcess`. */
export function readWorkspaceGetInDaemon(
  params: CanopyQueryParams<'core.workspace.get'>,
  caller: CanopyCallerDescriptor | undefined,
  inLegacyProjection: boolean,
  inProcess: () => Promise<CanopyQueryResult<'core.workspace.get'>>,
): Promise<CanopyQueryResult<'core.workspace.get'>> {
  return readInDaemon(
    'core.workspace.get',
    params,
    caller,
    inLegacyProjection,
    inProcess,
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

/** Tests only: close every per-caller daemon session. */
export function resetDaemonWorkspaceCursorsForTests(): void {
  for (const controller of callerOwners.values()) controller.abort();
  callerOwners.clear();
}

/** Drift reads main keeps outstanding at once; the rest queue in order. */
export const DAEMON_DRIFT_READ_CONCURRENCY = 4;
let driftReads = 0;
const driftWaiters: Array<() => void> = [];

/**
 * A worktree's drift counts (CAN-9910), served by the daemon only: there is
 * no in-process read, so on every host a daemon outage refuses as
 * `unavailable` (retry `same_request`), as the reads above do, and any other
 * refusal is the answer. A sidebar refresh asks for every worktree at once,
 * so reads past the bound wait here rather than overrun the daemon.
 */
export async function readWorkspaceDriftSummaryInDaemon(
  params: CoreWorkspaceDriftSummaryGetParams,
  caller: CanopyCallerDescriptor | undefined,
): Promise<CoreWorkspaceDriftSummaryGetResult> {
  if (driftReads < DAEMON_DRIFT_READ_CONCURRENCY) driftReads += 1;
  else await new Promise<void>((resolve) => driftWaiters.push(resolve));
  try {
    return await onDaemon(caller, (session) =>
      session.query('core.workspace.drift.summary.get', params),
    );
  } finally {
    // The slot passes straight to the next waiter, if any.
    const next = driftWaiters.shift();
    if (next) next();
    else driftReads -= 1;
  }
}

/**
 * A Cowork project's folder status (CAN-9912 L6), served by the daemon only
 * (Mike 12:14Z): no in-process read on any host. A daemon outage, or a daemon
 * that does not serve it (no W5 events), refuses as `unavailable` (retry
 * `same_request`); any other refusal, `not_found` included, is the answer.
 */
export function readCoworkFolderCheckInDaemon(
  params: { readonly workspaceId: string },
  caller: CanopyCallerDescriptor | undefined,
): Promise<CoworkFolderStatus> {
  return onDaemon(caller, (session) => {
    if (
      !session.manifest.has('operations', 'core.workspace.cowork.folder.check')
    )
      throw daemonWorktreeReadUnavailable();
    return session.query('core.workspace.cowork.folder.check', {
      workspaceId: params.workspaceId,
    });
  });
}
