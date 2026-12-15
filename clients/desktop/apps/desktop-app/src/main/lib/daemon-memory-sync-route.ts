import { join } from 'node:path';
import { app, BrowserWindow, powerMonitor } from 'electron';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  IPC_CHANNELS,
  type LocalMemoryScopeRequest,
  type MemorySyncSettingsPatch,
  type MemorySyncState,
  type MemorySyncConflict,
  type MemorySyncControlResult,
  type MemorySyncHistoryResult,
  type MemorySyncPreviewResult,
} from '@canopy/desktop-shared/types';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import {
  type SyncChangeResult,
  type SyncEffect,
  type SyncReplica,
  type SyncSnapshot,
} from '@canopy/protocol/canopy-core';
import {
  MEMORY_SYNC_CAPABILITY,
  MemoryAccountIdSchema,
  memoryReplicaPathSegments,
} from '@canopy/protocol/memory-sync';
import {
  beginLocalMemoryConsolidationRun,
  endLocalMemoryConsolidationRun,
} from '../memory/local/consolidation-run-tracker';
import { heldMemoryScopeLockId } from '@canopy/memory-store/memory-files';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import type * as ConsolidationRunRoute from './daemon-memory-consolidation-run-route';
import {
  broadcastLocalMemoryChanged,
  retargetLocalMemoryWatches,
} from '../memory/local/change-events';
import {
  localMemoryScopeDir,
  setLocalMemoryReplicaLocator,
} from '../memory/local/scope-resolver';
import {
  LocalMemoryNoteUnsyncableError,
  LocalMemoryReplicaUnavailableError,
  setLocalMemoryReplicaHooks,
  setLocalMemoryRoutingGate,
  type LocalMemoryReplicaHooks,
} from '../memory/local/replica-hooks';
import {
  peekCanopyCloudAccount,
  subscribeCanopyCloudAccountChanges,
} from './canopy-cloud-account-store';
import { getInstallId } from './install-identity';
import { readInstallationGeneration } from './installation-generation';
import { memoryToolsDaemonSession } from './daemon-memory-tools-route';
import { getDataDir } from './paths';
import { onWorkspaceMemoryBindingChanged } from './workspace-memory-binding-events';
import { sendToWebContents } from './web-contents-send';

export const DAEMON_MEMORY_SYNC_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Memory sync is unavailable.',
    retry: { kind: 'never' },
  });
}
function expectedAccount(): string | null {
  const entry = peekCanopyCloudAccount();
  if (
    !entry ||
    isGuestAccount(entry) ||
    !entry.capabilities.includes(MEMORY_SYNC_CAPABILITY)
  )
    return null;
  return MemoryAccountIdSchema.safeParse(entry.account?.id).data ?? null;
}
let owner: AbortController | undefined;
let connecting: Promise<ElectronDaemonClient> | undefined;
let projection: SyncSnapshot | undefined;
let deviceId: string | undefined;
let generation = 0;
let unsubscribe: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function replicaDir(accountId: string, item: SyncReplica): string {
  const segments = memoryReplicaPathSegments(
    accountId,
    item.folderProjectId
      ? { kind: 'project', projectId: item.folderProjectId }
      : item.scope,
  );
  return item.retired === null
    ? join(getDataDir(), ...segments)
    : join(
        getDataDir(),
        'memory-replicas',
        accountId,
        '.retired',
        item.retired,
      );
}
function signedInAccountId(): string | null {
  const id = projection?.accountId;
  return id && id === expectedAccount() ? id : null;
}
function replicaForDir(dir: string): SyncReplica | undefined {
  const id = signedInAccountId();
  return id
    ? projection?.replicas.find((item) => replicaDir(id, item) === dir)
    : undefined;
}
async function effect(
  dir: string,
  value: SyncEffect,
  // Consolidate only: asked after helper setup, right before the send. A
  // false answer sends nothing and resolves null.
  mayDispatch?: () => Promise<boolean>,
): Promise<SyncChangeResult | null> {
  const accountId = signedInAccountId();
  const replica = replicaForDir(dir);
  if (!accountId || !replica) throw new LocalMemoryReplicaUnavailableError();
  const version = generation;
  const client = await session();
  if (version !== generation || accountId !== signedInAccountId())
    throw new LocalMemoryReplicaUnavailableError();
  const send = (): Promise<SyncChangeResult> =>
    client.instruction('core.memory.sync.replica.change', {
      accountId,
      replica,
      effect: value,
    });
  const answer =
    value.kind === 'consolidate'
      ? await (
          await prepareHelper()
        ).inReplicaHelperSlot(dir, async () =>
          mayDispatch && !(await mayDispatch()) ? null : send(),
        )
      : await send();
  if (answer === null) return null;
  if (
    answer.status === 'too_large' ||
    answer.status === 'empty' ||
    answer.status === 'invalid'
  )
    throw new LocalMemoryNoteUnsyncableError(answer.status);
  if (answer.status === 'unavailable')
    throw new LocalMemoryReplicaUnavailableError();
  return answer;
}
const hooks: LocalMemoryReplicaHooks = {
  noteFields: (dir) =>
    replicaForDir(dir) && deviceId && projection?.state.deviceLabel
      ? { device: deviceId, deviceLabel: projection.state.deviceLabel }
      : null,
  replicaAccountId: (dir) => (replicaForDir(dir) ? signedInAccountId() : null),
  async queueNoteChange(dir, change) {
    await effect(dir, {
      kind: 'queue',
      lockId: heldMemoryScopeLockId(),
      change,
    });
  },
  async settleNoteChanges(dir) {
    await effect(dir, { kind: 'settle', lockId: heldMemoryScopeLockId() });
  },
  async dropNoteChange(dir, noteId) {
    await effect(dir, {
      kind: 'drop',
      lockId: heldMemoryScopeLockId(),
      noteId,
    });
  },
  noteChanged(dir) {
    void effect(dir, { kind: 'changed' }).catch(() => undefined);
  },
  usageRecorded(dir, counts, usedAt) {
    void effect(dir, { kind: 'usage', counts: [...counts], usedAt }).catch(
      () => undefined,
    );
  },
  async runSyncedConsolidation(dir, reason, shouldContinue) {
    const cancelled = { status: 'cancelled', reason: 'cancelled' } as const;
    const admitted = (): Promise<boolean> =>
      shouldContinue
        ? Promise.resolve()
            .then(shouldContinue)
            .catch(() => false)
        : Promise.resolve(true);
    if (!(await admitted())) return cancelled;
    // The daemon commits the run; the scheduler's admission (turn activity,
    // memory turned off) lives here. Helper setup can take longer than one
    // poll, and a cancel the daemon gets before the run is registered ends
    // nothing, so admission is asked again at dispatch and the watcher that
    // cancels over the wire starts only once the run is sent.
    const watch = new AbortController();
    let result: Awaited<ReturnType<typeof effect>>;
    try {
      result = await effect(dir, { kind: 'consolidate', reason }, async () => {
        if (!(await admitted())) return false;
        if (shouldContinue)
          void watchSyncedConsolidation(dir, shouldContinue, watch);
        return true;
      });
    } finally {
      watch.abort();
    }
    if (result === null) return cancelled;
    const { status, ...rest } = result;
    switch (status) {
      case 'success':
      case 'partial':
      case 'clean':
      case 'cancelled':
      case 'invalid-output':
      case 'failed':
        return { ...rest, status };
      default:
        throw unavailable();
    }
  },
};

const CONSOLIDATION_ADMISSION_POLL_MS = 1_000;
async function watchSyncedConsolidation(
  dir: string,
  shouldContinue: () => boolean | Promise<boolean>,
  watch: AbortController,
): Promise<void> {
  while (!watch.signal.aborted) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, CONSOLIDATION_ADMISSION_POLL_MS);
      timer.unref();
      watch.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
    if (watch.signal.aborted) return;
    const admitted = await Promise.resolve()
      .then(shouldContinue)
      .catch(() => false);
    if (admitted || watch.signal.aborted) continue;
    await effect(dir, { kind: 'cancel' }).catch(() => undefined);
    return;
  }
}

function project(next: SyncSnapshot | undefined, notify = false): void {
  const previous = projection;
  projection = next;
  if (
    !notify &&
    previous?.accountId === next?.accountId &&
    JSON.stringify(previous?.replicas) === JSON.stringify(next?.replicas)
  )
    return;
  const scopes = new Set<string>();
  for (const state of [previous, next]) {
    for (const item of state?.replicas ?? [])
      if (item.workspaceId) scopes.add(item.workspaceId);
  }
  retargetLocalMemoryWatches(localMemoryScopeDir);
  broadcastLocalMemoryChanged({ scope: 'user' });
  for (const workspaceId of scopes)
    broadcastLocalMemoryChanged({ scope: 'workspace', workspaceId });
}
function broadcast(state: MemorySyncState): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed())
      sendToWebContents(
        window.webContents,
        IPC_CHANNELS.memorySyncChanged,
        state,
      );
  }
}
function refresh(delay = 250): void {
  if (!owner) return;
  clearTimeout(timer);
  timer = setTimeout(() => {
    void readState(true).then(broadcast, () => refresh(5000));
  }, delay);
  timer.unref();
}
async function connect(signal: AbortSignal): Promise<ElectronDaemonClient> {
  if (!DAEMON_MEMORY_SYNC_PLATFORMS[hostPlatformOperatingSystem()])
    throw unavailable();
  // CAN-10106: no connection of its own. The daemon ties the sync engine to
  // this events stream, not to an id or a lease, and grants the desktop peer
  // by connection, so the stream rides memory tools' one session. Its abort
  // (below) closes only the stream.
  const client = await memoryToolsDaemonSession();
  if (signal.aborted) throw unavailable();
  const id = (await getInstallId()).toLowerCase();
  deviceId = id;
  let closed = false;
  const disconnected = (): void => {
    if (closed || signal.aborted) return;
    closed = true;
    connecting = undefined;
    // Keep the replica projection: a signed-in account's writes must still
    // resolve to its replica, where the next effect reconnects or refuses,
    // never to device-local memory that sync would not pick up later. An
    // account change clears it (attachMemorySync's subscription).
    generation++;
    refresh(1000);
  };
  const stream = await client.openStream(
    'core.memory.sync.events',
    {
      device: {
        deviceId: id,
        installationGeneration: await readInstallationGeneration(id),
        appVersion: app.getVersion(),
      },
      cursor: null,
    },
    {
      onFrame: (frame) => {
        if (signal.aborted || closed) return;
        if (frame.kind !== 'item') {
          disconnected();
          return;
        }
        if (frame.item.kind === 'changed') {
          // A first enable can start in the daemon without a desktop command.
          rereadRouting();
          refresh();
          return;
        }
        const { workspaceId, delayMs } = frame.item;
        const scope: LocalMemoryScopeRequest = workspaceId
          ? { scope: 'workspace', workspaceId }
          : { scope: 'user' };
        void import('../memory/local/consolidation-scheduler')
          .then((scheduler) =>
            scheduler.retryLocalMemoryConsolidation(scope, delayMs),
          )
          .catch(() => undefined);
      },
    },
  );
  if (closed || signal.aborted || client.signal.aborted) {
    stream.close();
    throw unavailable();
  }
  client.signal.addEventListener('abort', disconnected, { once: true });
  signal.addEventListener(
    'abort',
    () => {
      client.signal.removeEventListener('abort', disconnected);
      stream.close();
    },
    { once: true },
  );
  return client;
}
function session(): Promise<ElectronDaemonClient> {
  if (!owner) throw unavailable();
  const current = owner;
  connecting ??= connect(current.signal).catch(() => {
    if (owner === current) connecting = undefined;
    throw unavailable();
  });
  return connecting;
}
async function prepareHelper(): Promise<typeof ConsolidationRunRoute> {
  const helper = await import('./daemon-memory-consolidation-run-route');
  await helper.ensureMemoryHelper();
  return helper;
}
async function command<T>(
  call: (client: ElectronDaemonClient, accountId: string | null) => Promise<T>,
): Promise<T> {
  const version = generation;
  const id = expectedAccount();
  const client = await session();
  if (version !== generation || id !== expectedAccount()) throw unavailable();
  const value = await call(client, id);
  if (version !== generation || id !== expectedAccount()) throw unavailable();
  return value;
}
let requestSequence = 0;
let projectedSequence = 0;

// Routing gate: account scopes are unresolved until the daemon answers a
// state read begun after `rereadAfter` for the expected account, and while a
// first enable is in flight. Writes wait (replica-hooks) instead of falling
// back to device-local memory the account syncs; reads still resolve.
const ROUTING_SETTLE_TIMEOUT_MS = 15_000;
let answeredSequence = 0;
let rereadAfter = 0;
let applying = 0;
const routingWaiters = new Set<() => void>();
function routingPending(): boolean {
  if (!owner || expectedAccount() === null) return false;
  return applying > 0 || answeredSequence <= rereadAfter;
}
function routingChanged(): void {
  for (const waiter of [...routingWaiters]) waiter();
}
function rereadRouting(): void {
  rereadAfter = requestSequence;
}
function routingSettled(): Promise<void> {
  if (!routingPending()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const done = (): void => {
      clearTimeout(timeout);
      routingWaiters.delete(check);
    };
    const check = (): void => {
      if (routingPending()) return;
      done();
      resolve();
    };
    const timeout = setTimeout(() => {
      done();
      if (routingPending()) reject(new LocalMemoryReplicaUnavailableError());
      else resolve();
    }, ROUTING_SETTLE_TIMEOUT_MS);
    timeout.unref();
    routingWaiters.add(check);
  });
}

export function getMemorySyncState(): Promise<MemorySyncState> {
  return readState(false);
}
async function readState(notify: boolean): Promise<MemorySyncState> {
  const sequence = ++requestSequence;
  const next = await command((client) =>
    client.query('core.memory.sync.state.get', {}),
  );
  const expected = expectedAccount();
  // A null reply while signed in cannot confirm device-local routing.
  if (next.accountId !== expected) throw unavailable();
  answeredSequence = Math.max(answeredSequence, sequence);
  if (sequence < projectedSequence && projection) {
    routingChanged();
    return projection.state;
  }
  projectedSequence = sequence;
  project(next, notify);
  routingChanged();
  return next.state;
}
export const updateMemorySyncSettings = (
  patch: MemorySyncSettingsPatch,
): Promise<MemorySyncControlResult> =>
  command((client, accountId) =>
    client.instruction('core.memory.sync.settings.update', {
      accountId,
      patch,
    }),
  );
export const previewMemorySyncMerge = (
  workspaceId?: string,
): Promise<MemorySyncPreviewResult> =>
  command(async (client, accountId) => {
    if (accountId) await prepareHelper();
    return client.instruction('core.memory.sync.merge.preview', {
      accountId,
      workspaceId,
    });
  });
export const applyMemorySyncMerge = (
  previewId: string,
  workspaceId?: string,
): Promise<MemorySyncControlResult> =>
  command(async (client, accountId) => {
    // The local scheduler still owns device-only runs. Hold its reservation
    // for the duration of a first-enable upload, including a retired source.
    const dir = localMemoryScopeDir(
      workspaceId ? { scope: 'workspace', workspaceId } : { scope: 'user' },
    );
    if (!beginLocalMemoryConsolidationRun(dir, 'first_enable')) {
      return {
        ok: false,
        code: 'memory_busy',
        state: await getMemorySyncState(),
      };
    }
    // The daemon moves the scope into the replica under the source folder's
    // lock. A save that takes that lock next must not trust the projection
    // until it is read again (store.ts routingPending).
    applying++;
    try {
      return await client.instruction('core.memory.sync.merge.apply', {
        accountId,
        previewId,
        workspaceId,
      });
    } finally {
      applying--;
      rereadRouting();
      endLocalMemoryConsolidationRun(dir);
      refresh(0);
    }
  });
export const readMemorySyncConflict = (
  path: string,
): Promise<MemorySyncConflict | null> =>
  command((client, accountId) =>
    client.query('core.memory.sync.conflict.get', { accountId, path }),
  );
export const settleMemorySyncConflict = (
  path: string,
  action: 'restore' | 'dismiss',
): Promise<MemorySyncControlResult> =>
  command((client, accountId) =>
    client.instruction('core.memory.sync.conflict.resolve', {
      accountId,
      path,
      action,
    }),
  );
export const listMemorySyncHistory = (
  before: number | null,
): Promise<MemorySyncHistoryResult> =>
  command((client, accountId) =>
    client.query('core.memory.sync.history.list', { accountId, before }),
  );
export const restoreMemorySyncRevision = (
  revision: number,
): Promise<MemorySyncControlResult> =>
  command((client, accountId) =>
    client.instruction('core.memory.sync.restore', { accountId, revision }),
  );
export const deleteMemorySyncFromCloud = (): Promise<MemorySyncControlResult> =>
  command((client, accountId) =>
    client.instruction('core.memory.sync.cloud.delete', {
      accountId,
      confirmed: true,
    }),
  );
export const setMemorySyncProjectMemory = (
  workspaceId: string,
  keepOnThisComputer: boolean,
): Promise<MemorySyncControlResult> =>
  command((client, accountId) =>
    client.instruction('core.memory.sync.project.set', {
      accountId,
      workspaceId,
      keepOnThisComputer,
    }),
  );

function wake(reason: 'bindings' | 'resume'): void {
  void command((client) =>
    client.instruction('core.memory.sync.refresh', { reason }),
  ).then(
    () => refresh(),
    () => refresh(5000),
  );
}
export function attachMemorySync(): void {
  if (owner) return;
  owner = new AbortController();
  setLocalMemoryReplicaLocator({
    signedInAccountId,
    replicaDir: (id, scope) => {
      if (scope.scope === 'bot' || id !== signedInAccountId()) return null;
      const item = projection?.replicas.find((entry) =>
        scope.scope === 'user'
          ? entry.scope.kind === 'user'
          : entry.workspaceId === scope.workspaceId,
      );
      return item ? replicaDir(id, item) : null;
    },
  });
  setLocalMemoryReplicaHooks(hooks);
  rereadRouting();
  setLocalMemoryRoutingGate({
    accountId: expectedAccount,
    confirm: async () => {
      try {
        await readState(false);
      } catch {
        throw new LocalMemoryReplicaUnavailableError();
      }
    },
    settled: routingSettled,
    pending: routingPending,
  });
  let observed = expectedAccount();
  const offAccount = subscribeCanopyCloudAccountChanges(() => {
    const next = expectedAccount();
    if (observed !== next) {
      generation++;
      observed = next;
      rereadRouting();
      project(undefined);
    }
    routingChanged();
    refresh();
  });
  const offBindings = onWorkspaceMemoryBindingChanged(() => {
    // Keep the projection: the daemon refuses an effect on a replica the
    // binding no longer names, and writes wait for the re-read instead of
    // landing in device-local memory meanwhile.
    generation++;
    rereadRouting();
    wake('bindings');
  });
  const resume = (): void => wake('resume');
  powerMonitor.on('resume', resume);
  unsubscribe = (): void => {
    offAccount();
    offBindings();
    powerMonitor.removeListener('resume', resume);
  };
  refresh(0);
}
export function detachMemorySync(): void {
  generation++;
  owner?.abort();
  owner = undefined;
  connecting = undefined;
  unsubscribe?.();
  unsubscribe = undefined;
  clearTimeout(timer);
  projection = undefined;
  setLocalMemoryRoutingGate(null);
  setLocalMemoryReplicaHooks(null);
  setLocalMemoryReplicaLocator(null);
  routingChanged();
}
