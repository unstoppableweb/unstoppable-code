import { setTimeout as delay } from 'node:timers/promises';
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
import {
  CORE_MEMORY_TOOLS_REPLICA_SCHEMA_REVISION,
  MEMORY_GRANTS,
} from '@canopy/protocol/canopy-core';
import type * as P from '@canopy/protocol/canopy-core';
import type { LocalMemoryScopeRequest } from '@canopy/desktop-shared/types';
import { isBotsExperimentEnabled } from '../bots/gate';
import { isReadLeaseLost } from '../canopy-runtime/daemon-read-lease';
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
const SERVICE_UNAVAILABLE = 'The background service is unavailable.';
const RETRY_MSG =
  'Memory append was already dispatched to the background service; retry once it reconnects.';
const MAX_APPEND_KEYS = 512;
const REPLICA_READ_RETRY_DELAY_MS = 250;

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
const isAccountCheckRefusal = (e: unknown): boolean =>
  (e instanceof CanopyClientError || e instanceof CanopyOperationError) &&
  e.payload.kind === 'capability_unavailable' &&
  e.payload.code === undefined;
const toOpError = toMemoryOperationError;
const noteFallback = (r: ReturnType<typeof daemonUnreachableReason>): void => {
  if (r !== null) getElectronDaemonHealth().noteFallback('memory_tools', r);
};
const memoryUnavailable = (
  message: string,
  kind: 'never' | 'same_idempotency_key' | 'same_request',
): CanopyOperationError =>
  new CanopyOperationError({ kind: 'unavailable', message, retry: { kind } });
const readUnavailable = (): CanopyOperationError =>
  memoryUnavailable(SERVICE_UNAVAILABLE, 'same_request');

async function resolveDaemonWorkspace(
  scope: P.CanopyWorkspaceScope,
): Promise<string | null> {
  return scope.workspaceId === undefined || scope.worktreeId === undefined
    ? null
    : resolveMemoryWorkspaceId({
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
      });
}
function replicaAccountFor(workspaceId: string | null): string | undefined {
  const user = resolveLocalMemoryScope({ scope: 'user' });
  const workspace =
    workspaceId === null
      ? null
      : resolveLocalMemoryScope({ scope: 'workspace', workspaceId });
  return user.accountId ?? workspace?.accountId ?? undefined;
}
const servesReplicas = (s: ElectronDaemonClient, operation: string): boolean =>
  (s.manifest.schemaRevisions?.get(operation) ?? 1) >=
  CORE_MEMORY_TOOLS_REPLICA_SCHEMA_REVISION;
interface AppendAffinity {
  readonly daemonEpoch: string;
  readonly accountId: string | undefined;
}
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
function memoryToolsCaller(authorityId: string): P.CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:memory-tools',
    authorityId,
    interfaceKind: 'desktop',
    grants: [MEMORY_GRANTS.read, MEMORY_GRANTS.write],
  };
}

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
): Promise<T> {
  if (!selectDaemonMemoryTools()) throw readUnavailable();
  const activeOwner = owner;
  const session = await acquireSession('operations', op, activeOwner.signal);
  if (!session) throw readUnavailable();
  try {
    return await call(session);
  } catch (e) {
    if (isReadLeaseLost(e)) throw readUnavailable();
    if (
      session.signal.aborted &&
      !activeOwner.signal.aborted &&
      !signal?.aborted
    ) {
      noteFallback('connection_lost');
      throw readUnavailable();
    }
    throw toOpError(e);
  }
}

async function runScopedReadInDaemon<T>(
  op: 'core.memory.search' | 'core.memory.entry.get',
  scope: P.CanopyWorkspaceScope,
  signal: AbortSignal | undefined,
  call: (
    s: ElectronDaemonClient,
    account: { replicaAccountId?: string },
  ) => Promise<T>,
): Promise<T> {
  const workspaceId = await resolveDaemonWorkspace(scope);
  return runReadInDaemon(op, signal, async (s) => {
    const replicaAccountId = replicaAccountFor(workspaceId);
    if (replicaAccountId === undefined) return call(s, {});
    if (!servesReplicas(s, op)) throw readUnavailable();
    try {
      return await call(s, { replicaAccountId });
    } catch (e) {
      if (!isAccountCheckRefusal(e)) throw e;
      await delay(REPLICA_READ_RETRY_DELAY_MS, undefined, { signal }).catch(
        () => undefined,
      );
      if (signal?.aborted || s.signal.aborted) throw e;
      return call(s, { replicaAccountId });
    }
  });
}

export async function searchMemoryInDaemon(
  params: { scope: P.CanopyWorkspaceScope; query: string },
  context: CanopyHandlerContext,
): Promise<P.MemorySearchResult> {
  return runScopedReadInDaemon(
    'core.memory.search',
    params.scope,
    context.signal,
    (s, account) =>
      s.query(
        'core.memory.search',
        { ...params, ...account },
        { signal: context.signal },
      ),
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
): Promise<P.MemoryEntryGetResult> {
  return runScopedReadInDaemon(
    'core.memory.entry.get',
    params.scope,
    context.signal,
    (s, account) =>
      s.query(
        'core.memory.entry.get',
        { ...params, ...account },
        { signal: context.signal },
      ),
  );
}
export async function appendMemoryEntryInDaemon(
  params: P.MemoryEntryAppendParams,
  context: CanopyHandlerContext,
  onCommitted?: (scope: LocalMemoryScopeRequest) => void,
): Promise<AppendResult> {
  const key = `${context.caller.principalId}\0${params._meta.idempotencyKey}`;
  const account = localMemoryRoutingAccount();
  const settle = (): Promise<void> => localMemoryRoutingSettled(account);
  const run = async (): Promise<AppendResult> => {
    await settle();
    const prior = appendAffinity.get(key);
    const refusal = (): CanopyOperationError =>
      memoryUnavailable(
        prior ? RETRY_MSG : SERVICE_UNAVAILABLE,
        'same_idempotency_key',
      );
    if (!selectDaemonMemoryTools())
      throw prior
        ? memoryUnavailable(
            'Memory append was dispatched before the background service became unavailable; commit status is unknown.',
            'never',
          )
        : refusal();
    const workspaceId = await resolveDaemonWorkspace(params.scope);
    const activeOwner = owner;
    const session = await acquireSession(
      'operations',
      'core.memory.entry.append',
      activeOwner.signal,
    );
    if (!session) throw refusal();
    await settle();
    const replicaAccountId = replicaAccountFor(workspaceId);
    const { daemonEpoch } = session.identity;
    if (prior && prior.daemonEpoch !== daemonEpoch)
      throw memoryUnavailable(
        'The background service restarted after this memory append was dispatched; commit status is unknown.',
        'never',
      );
    if (prior && prior.accountId !== replicaAccountId)
      throw memoryUnavailable(
        'Memory append was dispatched before this scope changed; commit status is unknown.',
        'never',
      );
    if (
      replicaAccountId !== undefined &&
      !servesReplicas(session, 'core.memory.entry.append')
    )
      throw refusal();
    recordAppendAffinity(key, { daemonEpoch, accountId: replicaAccountId });
    try {
      const res = await session.instruction(
        'core.memory.entry.append',
        {
          ...params,
          ...(replicaAccountId !== undefined && { replicaAccountId }),
        },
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
        if (!prior) appendAffinity.delete(key);
        throw refusal();
      }
      if (session.signal.aborted && !activeOwner.signal.aborted)
        noteFallback('connection_lost');
      const error = toOpError(e);
      if (
        replicaAccountId !== undefined &&
        error instanceof CanopyOperationError &&
        error.payload.kind === 'capability_unavailable'
      )
        throw memoryUnavailable(
          'The memory account could not be confirmed for this memory append; commit status is unknown.',
          'never',
        );
      throw error;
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
  const res = await runReadInDaemon(
    'core.memory.scopes.list',
    context.signal,
    (s) => s.query('core.memory.scopes.list', {}, { signal: context.signal }),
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
