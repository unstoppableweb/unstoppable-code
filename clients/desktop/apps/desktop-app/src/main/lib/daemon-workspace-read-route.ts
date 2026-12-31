import { createHash } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { CORE_WORK_ENTRY_READ_GRANT } from '@canopy/protocol/canopy-core';
import type {
  CanopyCallerDescriptor,
  CanopyQueryHandlerMap,
  CanopyQueryParams,
  CanopyQueryResult,
  CoreWorkspaceDriftSummaryGetParams,
  CoreWorkspaceDriftSummaryGetResult,
  CoreWorkspaceTaskGetParams,
  CoreWorkspaceTaskGetResult,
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
import { isReadLeaseLost } from '../canopy-runtime/daemon-read-lease';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  daemonWorktreeReadUnavailable,
  onDaemonCallerFailClosed,
} from '../canopy-runtime/electron-daemon-worktree-access';
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { isW5DaemonFlipCompiled } from './w5-flip-gate';

export const DAEMON_WORKSPACE_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const DAEMON_CALLER_SESSION_LIMIT = 16;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonWorkspaceRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_WORKSPACE_READ_PLATFORMS[platform] === true &&
    isW5DaemonFlipCompiled()
  );
}

const callerOwners = new Map<string, AbortController>();

type WorkspaceReadOperation = 'core.workspace.list' | 'core.workspace.get';

type DaemonSession = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>['client'];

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

interface ReadClient {
  readonly clientInstanceId: string;
  readonly owner: AbortSignal;
}

function callerClient(caller: CanopyCallerDescriptor | undefined): ReadClient {
  const clientInstanceId = daemonClientInstanceId(caller);
  return { clientInstanceId, owner: sessionOwner(clientInstanceId) };
}

const COWORK_FOLDER_CHECK_CLIENT: ReadClient = {
  clientInstanceId: 'electron-main:cowork-folder-check',
  owner: new AbortController().signal,
};
const COWORK_FOLDER_CHECK_LIMIT_MS = 5_000;

type DaemonSend<Result> = (
  session: DaemonSession,
  daemonAuthorityId: string,
) => Promise<Result>;

async function queryOnSession<Result>(
  reader: CanopyCallerDescriptor | ReadClient | undefined,
  send: DaemonSend<Result>,
): Promise<Result> {
  getElectronDaemonHealth().setConsumerEnabled('workspace_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const { clientInstanceId, owner: ownerSignal } =
    reader && 'owner' in reader ? reader : callerClient(reader);
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.workspace.read'],
  };
  let session: DaemonSession;
  try {
    session = (await getElectronDaemonConnections().get(caller, ownerSignal))
      .client;
  } catch (error) {
    throw ownerSignal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
  try {
    return await send(session, authorityId);
  } catch (error) {
    throw session.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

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

async function onDaemon<Result>(
  reader: CanopyCallerDescriptor | ReadClient | undefined,
  send: DaemonSend<Result>,
): Promise<Result> {
  if (getElectronDaemonHealth().isLatched())
    throw daemonWorktreeReadUnavailable();
  try {
    return await queryOnSession(reader, send);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('workspace_reads', reason);
      throw daemonWorktreeReadUnavailable();
    }
    if (isReadLeaseLost(error)) throw daemonWorktreeReadUnavailable();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

function readInDaemon<Result>(
  operation: WorkspaceReadOperation,
  params:
    | CanopyQueryParams<'core.workspace.list'>
    | CanopyQueryParams<'core.workspace.get'>,
  caller: CanopyCallerDescriptor | undefined,
  inLegacyProjection: boolean,
  inProcess: () => Promise<Result>,
): Promise<Result> {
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
      session.query(
        operation,
        withDaemonAuthority(params, authorityId) as never,
      ) as Promise<never>,
  );
}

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

export function resetDaemonWorkspaceCursorsForTests(): void {
  for (const controller of callerOwners.values()) controller.abort();
  callerOwners.clear();
}

export const DAEMON_DRIFT_READ_CONCURRENCY = 4;
let driftReads = 0;
const driftWaiters: Array<() => void> = [];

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
    const next = driftWaiters.shift();
    if (next) next();
    else driftReads -= 1;
  }
}

export function readCoworkFolderCheckInDaemon(params: {
  readonly workspaceId: string;
}): Promise<CoworkFolderStatus> {
  return onDaemon(COWORK_FOLDER_CHECK_CLIENT, async (session) => {
    if (
      !session.manifest.has('operations', 'core.workspace.cowork.folder.check')
    )
      throw daemonWorktreeReadUnavailable();
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), COWORK_FOLDER_CHECK_LIMIT_MS);
    try {
      return await session.query(
        'core.workspace.cowork.folder.check',
        { workspaceId: params.workspaceId },
        { signal: limit.signal },
      );
    } catch (error) {
      throw limit.signal.aborted ? daemonWorktreeReadUnavailable() : error;
    } finally {
      clearTimeout(timer);
    }
  });
}

export async function readProjectTaskInDaemon(
  params: CoreWorkspaceTaskGetParams,
  caller: CanopyCallerDescriptor | undefined,
): Promise<CoreWorkspaceTaskGetResult> {
  const answer = await onDaemonCallerFailClosed(
    caller,
    ['core.workspace.read', 'core.worktree.read', CORE_WORK_ENTRY_READ_GRANT],
    'core.workspace.task.get',
    (session) => session.query('core.workspace.task.get', params),
  );
  if (answer === null) throw daemonWorktreeReadUnavailable();
  return answer;
}
