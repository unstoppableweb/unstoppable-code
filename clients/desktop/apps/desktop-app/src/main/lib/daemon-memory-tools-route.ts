import {
  CanopyClientError,
  type CanopyClientStreamFrame,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { MEMORY_GRANTS } from '@canopy/protocol/canopy-core';
import type * as P from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import { isBotsExperimentEnabled } from '../bots/gate';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonConnectionsDisposed,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  localMemoryRoutingAccount,
  localMemoryRoutingSettled,
} from '../memory/local/replica-hooks';
import { resolveLocalMemoryScope } from '../memory/local/scope-resolver';
import { resolveMemoryWorkspaceId } from '../memory/local/workspace-scope';
import {
  selectDaemonMemoryRoute,
  toMemoryOperationError,
} from './daemon-memory-session';

const LEASE_REQUIRED =
  'This operation requires a live client lease on this connection.';
const RETRY_MSG =
  'Memory append was already dispatched to the background service; retry once it reconnects.';
const MAX_APPEND_KEYS = 512;

/** Which hosts route memory agent tools and scope events to the daemon. */
export const DAEMON_MEMORY_TOOLS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const selectDaemonMemoryTools = (): boolean =>
  selectDaemonMemoryRoute(DAEMON_MEMORY_TOOLS_PLATFORMS);
const isLeaseRefusal = (e: unknown): boolean => {
  const p =
    e instanceof CanopyClientError || e instanceof CanopyOperationError
      ? e.payload
      : undefined;
  return (
    p?.kind === 'not_found' &&
    p.code === undefined &&
    p.message === LEASE_REQUIRED
  );
};
const toOpError = toMemoryOperationError;
const isReplica = (t: P.ExplorerMemoryTarget): boolean =>
  resolveLocalMemoryScope(t).location === 'account-replica';
const noteFallback = (r: ReturnType<typeof daemonUnreachableReason>): void => {
  if (r !== null) getElectronDaemonHealth().noteFallback('memory_tools', r);
};
const memoryUnavailable = (
  message: string,
  kind: 'never' | 'same_idempotency_key' | 'same_request',
): CanopyOperationError =>
  new CanopyOperationError({ kind: 'unavailable', message, retry: { kind } });
async function resolveDaemonWorkspace(
  scope: P.CanopyWorkspaceScope,
): Promise<string | null | false> {
  if (
    !selectDaemonMemoryTools() ||
    (scope.workspaceId !== undefined && isBotProjectId(scope.workspaceId)) ||
    isReplica({ scope: 'user' })
  )
    return false;
  if (scope.workspaceId === undefined || scope.worktreeId === undefined)
    return null;
  try {
    const id = await resolveMemoryWorkspaceId({
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    });
    return id !== null && isReplica({ scope: 'workspace', workspaceId: id })
      ? false
      : id;
  } catch {
    return false;
  }
}
type AppendAffinity =
  | { readonly kind: 'in-process' }
  | { readonly kind: 'daemon'; readonly daemonEpoch: string };
type AppendResult = { memory: P.MemoryScopeKind; fileKey: string };
const appendAffinity = new Map<string, AppendAffinity>();
const inFlightAppend = new Map<string, Promise<unknown>>();
let owner = new AbortController();
if (typeof onElectronDaemonConnectionsDisposed === 'function')
  onElectronDaemonConnectionsDisposed(() => {
    owner.abort();
    owner = new AbortController();
  });
function recordAppendAffinity(key: string, affinity: AppendAffinity): void {
  appendAffinity.delete(key);
  if (appendAffinity.size >= MAX_APPEND_KEYS) {
    const evict = Array.from(appendAffinity.keys()).find(
      (k) => !inFlightAppend.has(k),
    );
    if (evict !== undefined) appendAffinity.delete(evict);
  }
  appendAffinity.set(key, affinity);
}
/**
 * The one caller memory tools and memory sync share (CAN-10106). The
 * connection service caches a session per whole caller and owner, and the
 * daemon grants this peer by connection, not by these grants, so the same
 * descriptor and owner mean one socket and one lease for both.
 */
function memoryToolsCaller(authorityId: string): P.CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:memory-tools',
    authorityId,
    interfaceKind: 'desktop',
    grants: [MEMORY_GRANTS.read, MEMORY_GRANTS.write],
  };
}

/**
 * Memory sync's events stream rides memory tools' session: the same caller
 * and owner hand back the cached session, so sync never sets up a second
 * connection that tools' calls would queue behind. The session belongs to
 * memory tools' owner; sync closes only its own stream, never the session.
 */
export async function memoryToolsDaemonSession(): Promise<ElectronDaemonClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  return (
    await getElectronDaemonConnections().get(
      memoryToolsCaller(authorityId),
      owner.signal,
    )
  ).client;
}

async function acquireSession(
  section: 'operations' | 'streams',
  operation: string,
  ownerSignal: AbortSignal,
): Promise<ElectronDaemonClient | null> {
  getElectronDaemonHealth().setConsumerEnabled('memory_tools', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (e) {
    noteFallback(
      daemonUnreachableReason(markUnreachable(e, 'host_unavailable')),
    );
    return null;
  }
  let session: ElectronDaemonClient;
  try {
    session = (
      await getElectronDaemonConnections().get(
        memoryToolsCaller(authorityId),
        ownerSignal,
      )
    ).client;
  } catch (e) {
    const r = daemonUnreachableReason(e);
    if (r !== null) {
      noteFallback(r);
      return null;
    }
    throw toOpError(e);
  }
  return session.manifest.has(section, operation) ? session : null;
}

async function runReadInDaemon<T>(
  op: string,
  signal: AbortSignal | undefined,
  call: (s: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  const activeOwner = owner;
  const session = await acquireSession('operations', op, activeOwner.signal);
  if (!session) return inProcess();
  try {
    return await call(session);
  } catch (e) {
    if (isLeaseRefusal(e)) return inProcess();
    if (
      session.signal.aborted &&
      !activeOwner.signal.aborted &&
      !signal?.aborted
    ) {
      noteFallback('connection_lost');
      return inProcess();
    }
    throw toOpError(e);
  }
}

export async function searchMemoryInDaemon(
  params: { scope: P.CanopyWorkspaceScope; query: string },
  context: CanopyHandlerContext,
  inProcess: () => Promise<P.MemorySearchResult>,
): Promise<P.MemorySearchResult> {
  return (await resolveDaemonWorkspace(params.scope)) === false
    ? inProcess()
    : runReadInDaemon(
        'core.memory.search',
        context.signal,
        (s) =>
          s.query('core.memory.search', params, { signal: context.signal }),
        inProcess,
      );
}
export async function getMemoryEntryInDaemon(
  params: {
    scope: P.CanopyWorkspaceScope;
    memory: P.MemoryScopeKind;
    projectId?: string;
    fileKey: string;
  },
  context: CanopyHandlerContext,
  inProcess: () => Promise<P.MemoryEntryGetResult>,
): Promise<P.MemoryEntryGetResult> {
  if (params.projectId !== undefined) return inProcess();
  if ((await resolveDaemonWorkspace(params.scope)) === false)
    return inProcess();
  return runReadInDaemon(
    'core.memory.entry.get',
    context.signal,
    (s) => s.query('core.memory.entry.get', params, { signal: context.signal }),
    inProcess,
  );
}
export async function appendMemoryEntryInDaemon(
  params: P.MemoryEntryAppendParams,
  context: CanopyHandlerContext,
  inProcess: () => Promise<AppendResult>,
  onCommitted?: (scope: LocalMemoryScopeRequest) => void,
): Promise<AppendResult> {
  const key = `${context.caller.principalId}\0${params._meta.idempotencyKey}`;
  const bot = isBotProjectId(params.scope.workspaceId ?? '');
  const account = bot ? null : localMemoryRoutingAccount();
  const settle = async (): Promise<void> => {
    if (!bot) await localMemoryRoutingSettled(account);
  };
  const fallbackInProcess = async (): Promise<AppendResult> => {
    await settle();
    recordAppendAffinity(key, { kind: 'in-process' });
    return inProcess();
  };
  const run = async (): Promise<AppendResult> => {
    await settle();
    const prior = appendAffinity.get(key);
    if (prior?.kind === 'in-process') return inProcess();
    const workspaceId = await resolveDaemonWorkspace(params.scope);
    if (workspaceId === false) {
      if (prior?.kind === 'daemon')
        throw memoryUnavailable(
          'Memory append was dispatched before this scope changed; commit status is unknown.',
          'never',
        );
      return fallbackInProcess();
    }
    const activeOwner = owner;
    const session = await acquireSession(
      'operations',
      'core.memory.entry.append',
      activeOwner.signal,
    );
    if (!session) {
      if (prior?.kind === 'daemon')
        throw memoryUnavailable(RETRY_MSG, 'same_idempotency_key');
      return fallbackInProcess();
    }
    await settle();
    if (
      !bot &&
      (isReplica({ scope: 'user' }) ||
        (workspaceId !== null &&
          isReplica({ scope: 'workspace', workspaceId })))
    ) {
      if (prior?.kind === 'daemon')
        throw memoryUnavailable(RETRY_MSG, 'same_idempotency_key');
      return fallbackInProcess();
    }
    const { daemonEpoch } = session.identity;
    if (prior?.kind === 'daemon' && prior.daemonEpoch !== daemonEpoch)
      throw memoryUnavailable(
        'The background service restarted after this memory append was dispatched; commit status is unknown.',
        'never',
      );
    recordAppendAffinity(key, { kind: 'daemon', daemonEpoch });
    try {
      const res = await session.instruction(
        'core.memory.entry.append',
        params,
        {
          signal: context.signal,
        },
      );
      if (onCommitted && res.memory === 'user') onCommitted({ scope: 'user' });
      else if (
        onCommitted &&
        res.memory === 'workspace' &&
        workspaceId !== null
      )
        onCommitted({ scope: 'workspace', workspaceId });
      return res;
    } catch (e) {
      if (isLeaseRefusal(e)) {
        if (prior === undefined) return fallbackInProcess();
        throw memoryUnavailable(RETRY_MSG, 'same_idempotency_key');
      }
      if (session.signal.aborted && !activeOwner.signal.aborted)
        noteFallback('connection_lost');
      throw toOpError(e);
    }
  };
  const next = (inFlightAppend.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(run);
  inFlightAppend.set(key, next);
  try {
    return await next;
  } finally {
    if (inFlightAppend.get(key) === next) inFlightAppend.delete(key);
  }
}

/**
 * `core.memory.scopes.list` is reached only by this computer's own windows
 * (the Memory scope picker over the renderer relay); agents are refused and
 * remote windows never ask. It fails closed (CAN-9913 PR 7.11j): a latched or
 * unreachable daemon (host setup included), a daemon that does not serve the
 * read, a session that closes under it or a lapsed lease refuses as
 * `unavailable` (retry same_request), and nothing is read in process.
 */
export async function listMemoryScopesInDaemon(
  context: CanopyHandlerContext,
): Promise<P.MemoryScopesListResult> {
  const { caller: c } = context;
  if (
    c.principalId === 'local-desktop-user' &&
    c.interfaceKind === 'mcp' &&
    c.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    c.clientInstanceId.startsWith('agent-action:') &&
    c.clientInstanceId.length > 13
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'The memory scope list is not available to agents.',
      retry: { kind: 'never' },
    });
  if (!isBotsExperimentEnabled()) return { botIds: [] };
  const refuse = (): Promise<never> =>
    Promise.reject(
      memoryUnavailable(
        'The background service is unavailable.',
        'same_request',
      ),
    );
  if (!selectDaemonMemoryTools()) return refuse();
  const res = await runReadInDaemon(
    'core.memory.scopes.list',
    context.signal,
    (s) => s.query('core.memory.scopes.list', {}, { signal: context.signal }),
    refuse,
  );
  return isBotsExperimentEnabled() ? res : { botIds: [] };
}

export interface DaemonMemoryScopeStreamHandle {
  close(): void;
}
export type DaemonMemoryScopeStreamCloseReason =
  | 'ended'
  | 'disconnected'
  | 'disposed';
type ScopeHandle = CanopyClientStreamHandle<
  P.MemoryScopeEventsItem,
  P.MemoryScopeEventsEnd
>;
type ScopeFrame = CanopyClientStreamFrame<
  P.MemoryScopeEventsItem,
  P.MemoryScopeEventsEnd
>;
export async function openMemoryScopeEventsInDaemon(
  target: P.ExplorerMemoryTarget,
  onChanged: (changedTarget: P.ExplorerMemoryTarget) => void,
  onClosed?: (reason: DaemonMemoryScopeStreamCloseReason) => void,
): Promise<DaemonMemoryScopeStreamHandle | 'refused' | 'disposed' | null> {
  if (!selectDaemonMemoryTools()) return null;
  // An account replica streams from the daemon too (CAN-9910 PR1); main
  // reopens the stream when its projection moves the scope's folder.
  const activeOwner = owner;
  const session = await acquireSession(
    'streams',
    'core.memory.scope.events',
    activeOwner.signal,
  );
  if (!session) return activeOwner.signal.aborted ? 'disposed' : null;
  let closed = false;
  let closeEarly = false;
  let handle: ScopeHandle | null = null;
  const finish = (n: DaemonMemoryScopeStreamCloseReason | false): void => {
    if (closed) return;
    closed = true;
    session.signal.removeEventListener('abort', onDisconnect);
    if (handle) handle.close();
    else closeEarly = true;
    if (n !== false) onClosed?.(n);
  };
  const onDisconnect = (): void => {
    if (!activeOwner.signal.aborted) noteFallback('connection_lost');
    finish(activeOwner.signal.aborted ? 'disposed' : 'disconnected');
  };
  const onFrame = (frame: ScopeFrame): void => {
    if (!closed)
      if (frame.kind === 'item') onChanged(frame.item.target);
      else finish('ended');
  };
  try {
    handle = await session.openStream(
      'core.memory.scope.events',
      { target, cursor: null },
      { onFrame },
    );
  } catch (e) {
    closed = true;
    if (activeOwner.signal.aborted) return 'disposed';
    if (
      e instanceof CanopyClientError &&
      (e.payload.code === 'core.memory.scopeUnavailable' ||
        e.payload.kind === 'permission_denied')
    )
      return 'refused';
    if (!isLeaseRefusal(e) && session.signal.aborted)
      noteFallback('connection_lost');
    return null;
  }
  if (closeEarly || session.signal.aborted) {
    handle.close();
    if (activeOwner.signal.aborted) return 'disposed';
    return closeEarly && target.scope === 'bot' ? 'refused' : null;
  }
  session.signal.addEventListener('abort', onDisconnect, { once: true });
  return { close: (): void => finish(false) };
}
