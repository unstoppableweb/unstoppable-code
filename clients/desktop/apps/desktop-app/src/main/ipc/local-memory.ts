import {
  canopyPermissionDeniedError,
  canopyUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import {
  IPC_CHANNELS,
  type LocalMemoryConsolidationStatus,
  type LocalMemoryDocument,
  type LocalMemoryFileSummary,
  type LocalMemoryRebuildResponse,
  type LocalMemoryScopeRequest,
  type LocalMemorySnapshotRestoreResponse,
  type LocalMemorySnapshotSummary,
} from '@canopy/desktop-shared/types';
import {
  BrowserWindow,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import { randomUUID } from 'node:crypto';
import {
  MEMORY_GRANTS,
  type CanopyCallerDescriptor,
  type MemoryTarget,
  type ExplorerMemoryTarget,
  type MemoryConsolidationStatusGetResult,
} from '@canopy/protocol/canopy-core';
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';
import { LOCAL_MEMORY_CHAT_SCOPE_SENTINELS } from '@canopy/desktop-shared/lib/local-memory-scope';
import { isBotsExperimentEnabled } from '../bots/gate';
import {
  isCurrentDesktopMainFrame,
  remoteBridgeCaller,
} from '../canopy-runtime/desktop-ipc-caller';
import { getActiveDesktopRuntimeIfAccepting } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { getDataDir } from '../lib/paths';
import { validateId } from '../lib/validation';
import {
  broadcastLocalMemoryChanged,
  dropBotLocalMemoryWatches,
  unwatchLocalMemoryScope,
  watchBotLocalMemoryScope,
  watchLocalMemoryScope,
} from '../memory/local/change-events';
import { localMemoryRoutingSettled } from '../memory/local/replica-hooks';
import { localMemoryStore } from '../memory/local/memory-store';
import { backfillMemoryScopeBeforeRead } from '../memory/local/edit-coordination';
import {
  beginLocalMemoryConsolidationRun,
  endLocalMemoryConsolidationRun,
} from '../memory/local/consolidation-run-tracker';
import {
  assertBotMemoryAdmitted,
  isBotMemoryAdmitted,
  resolveLocalMemoryPolicy,
} from '../memory/local/policy';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { getLabsExperimentsService } from '../services/labs-experiments-runtime';
import { registerIpcHandler } from './register';
import {
  deleteMemoryDocumentInDaemon,
  deleteMemoryItemInDaemon,
  listBotMemorySnapshotsInDaemon,
  readMemoryConsolidationStatusInDaemon,
  restoreMemorySnapshotInDaemon,
  listMemoryDocumentsInDaemon,
  readMemoryDocumentInDaemon,
  updateMemoryItemInDaemon,
  writeMemoryDocumentInDaemon,
} from '../lib/daemon-memory-explorer-route';
import {
  listMemoryReplacementFiles,
  memoryReplacementRevision,
} from '@canopy/memory-store/memory-replacement-files';
import {
  assertBotMemoryScopePathContained,
  runWithMemoryWriteAdmission,
} from '@canopy/memory-store/memory-files';
import {
  consolidateMemoryInDaemon,
  rebuildMemoryInDaemon,
} from '../lib/daemon-memory-consolidation-run-route';
import { listMemorySnapshotsInDaemon } from '../lib/daemon-memory-maintenance-read-route';

function scopeToExplorerTarget(
  scope: LocalMemoryScopeRequest,
): ExplorerMemoryTarget {
  if (scope.scope === 'user') return { scope: 'user' };
  if (scope.scope === 'workspace')
    return { scope: 'workspace', workspaceId: scope.workspaceId };
  return { scope: 'bot', botId: scope.botId };
}

/** The Bot snapshot list reads a device-local Bot from the daemon (M-Bot). */
function shouldUseDaemonExplorer(scope: LocalMemoryScopeRequest): boolean {
  return localMemoryStore.resolve(scope).location === 'device-local';
}

/**
 * This computer's own windows fail closed on a daemon outage (unavailable, no
 * in-process read or write); Remote Control keeps its fallback
 * (CAN-9913 PR 7.11y, Ruling 19:10).
 */
function failsClosed(event: IpcMainInvokeEvent): boolean {
  return resolveRemoteBridgeSender(event.sender) === null;
}

/**
 * Whether the scope is the signed-in account's synced replica, which
 * core-daemon serves (CAN-9910 PR1). Main's projection only picks the outage
 * policy; the daemon resolves the folder itself.
 */
function isAccountReplica(scope: LocalMemoryScopeRequest): boolean {
  return (
    scope.scope !== 'bot' &&
    localMemoryStore.resolve(scope).location !== 'device-local'
  );
}

function replicaInProcessRefused(): Promise<never> {
  return Promise.reject(canopyUnavailableError());
}

/**
 * Where an Explorer call may run if the daemon can't take it. An account
 * replica is the daemon's for every sender (CAN-9910 PR1): main never reads
 * or writes one in process, so its call fails closed. Device-local memory
 * keeps the sender's outage policy.
 */
function explorerRoute<T>(
  event: IpcMainInvokeEvent,
  scope: LocalMemoryScopeRequest,
  inProcess: () => Promise<T>,
): { inProcess: () => Promise<T>; failClosed: boolean } {
  return isAccountReplica(scope)
    ? { inProcess: replicaInProcessRefused, failClosed: true }
    : { inProcess, failClosed: failsClosed(event) };
}

/**
 * Runs `read` on a Bot's own memory folder while the memory policy admits the
 * Bot, rechecked under the scope's write lock (a legacy backfill writes).
 */
async function admittedBotScopeRead<T>(
  botId: Extract<LocalMemoryScopeRequest, { scope: 'bot' }>['botId'],
  scopeDir: string,
  read: () => Promise<T>,
): Promise<T> {
  await assertBotMemoryAdmitted(botId);
  await assertBotMemoryScopePathContained(scopeDir);
  return runWithMemoryWriteAdmission(() => isBotMemoryAdmitted(botId), read);
}

interface BotWatchAdmission {
  isCurrent(): boolean;
  onRegistered(): void;
  cancel(): void;
}

interface PendingBotWatchAdmission {
  cancel(): void;
}

const pendingBotWatchAdmissions = new Map<string, PendingBotWatchAdmission[]>();
// One step per Bots on-to-off transition. A Bot request that began before a
// step is refused, also when Labs is on again by the time its policy read
// returns.
let botLabsGeneration = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Invalid memory request.');
  return value;
}

function scopeRequestShape(value: unknown): LocalMemoryScopeRequest {
  const request = record(value);
  if (request.scope === 'user') return { scope: 'user' };
  if (request.scope === 'bot') {
    if (typeof request.botId !== 'string' || !isBotId(request.botId))
      throw new Error('Choose a memory workspace.');
    return { scope: 'bot', botId: request.botId };
  }
  if (
    request.scope !== 'workspace' ||
    typeof request.workspaceId !== 'string' ||
    LOCAL_MEMORY_CHAT_SCOPE_SENTINELS.has(request.workspaceId)
  )
    throw new Error('Choose a memory workspace.');
  validateId(request.workspaceId, 'workspaceId');
  return { scope: 'workspace', workspaceId: request.workspaceId };
}

async function scopeRequest(
  value: unknown,
  isCurrent: () => boolean,
): Promise<LocalMemoryScopeRequest> {
  const scope = scopeRequestShape(value);
  if (scope.scope !== 'bot') return scope;
  if (!isCurrent()) throw new Error('Choose a memory workspace.');
  const generation = botLabsGeneration;
  const projectId = projectIdForBotId(scope.botId);
  let policy: Awaited<ReturnType<typeof resolveLocalMemoryPolicy>>;
  try {
    policy = await resolveLocalMemoryPolicy({
      projectId,
      worktreeId: projectId,
    });
  } catch {
    throw new Error('Choose a memory workspace.');
  }
  if (
    policy.kind !== 'bot' ||
    policy.botId !== scope.botId ||
    !isCurrent() ||
    botLabsGeneration !== generation
  )
    throw new Error('Choose a memory workspace.');
  return scope;
}

function botWatchAdmissionKey(
  scope: Extract<LocalMemoryScopeRequest, { scope: 'bot' }>,
  senderId: number,
): string {
  return `${senderId}:${scope.botId}`;
}

function removePendingBotWatchAdmission(
  key: string,
  admission: PendingBotWatchAdmission,
): void {
  const pending = pendingBotWatchAdmissions.get(key);
  if (!pending) return;
  const index = pending.indexOf(admission);
  if (index >= 0) pending.splice(index, 1);
  if (pending.length === 0) pendingBotWatchAdmissions.delete(key);
}

function beginBotWatchAdmission(
  scope: Extract<LocalMemoryScopeRequest, { scope: 'bot' }>,
  sender: WebContents,
  isCurrent: () => boolean,
): BotWatchAdmission {
  const key = botWatchAdmissionKey(scope, sender.id);
  const window = BrowserWindow.fromWebContents(sender);
  let active = true;
  let removeFromPending = (): void => undefined;
  const finish = (): void => {
    if (!active) return;
    active = false;
    sender.removeListener('destroyed', finish);
    window?.removeListener('closed', finish);
    removeFromPending();
  };
  const admission: BotWatchAdmission = {
    isCurrent: (): boolean => active && isCurrent(),
    onRegistered: finish,
    cancel: finish,
  };
  const pendingAdmission: PendingBotWatchAdmission = { cancel: finish };
  const pending = pendingBotWatchAdmissions.get(key) ?? [];
  pending.push(pendingAdmission);
  pendingBotWatchAdmissions.set(key, pending);
  removeFromPending = (): void =>
    removePendingBotWatchAdmission(key, pendingAdmission);
  sender.once('destroyed', finish);
  window?.once('closed', finish);
  return admission;
}

function cancelOnePendingBotWatch(
  scope: Extract<LocalMemoryScopeRequest, { scope: 'bot' }>,
  senderId: number,
): boolean {
  const pending = pendingBotWatchAdmissions.get(
    botWatchAdmissionKey(scope, senderId),
  );
  const admission = pending?.[0];
  if (!admission) return false;
  admission.cancel();
  return true;
}

function releaseBotWatches(): void {
  botLabsGeneration += 1;
  for (const pending of pendingBotWatchAdmissions.values()) {
    for (const admission of pending.slice()) admission.cancel();
  }
  dropBotLocalMemoryWatches();
}

async function watchBotScope(
  scope: Extract<LocalMemoryScopeRequest, { scope: 'bot' }>,
  sender: WebContents,
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent() || !isBotsExperimentEnabled())
    throw new Error('Choose a memory workspace.');
  const generation = botLabsGeneration;
  const admission = beginBotWatchAdmission(
    scope,
    sender,
    () => isCurrent() && botLabsGeneration === generation,
  );
  try {
    if (!admission.isCurrent()) return;
    const projectId = projectIdForBotId(scope.botId);
    const policy = await resolveLocalMemoryPolicy({
      projectId,
      worktreeId: projectId,
    });
    if (!admission.isCurrent()) return;
    if (policy.kind !== 'bot' || policy.botId !== scope.botId)
      throw new Error('Choose a memory workspace.');
    await watchBotLocalMemoryScope(
      scope,
      localMemoryStore.resolve(scope).dir,
      sender,
      admission,
    );
  } catch {
    if (admission.isCurrent()) throw new Error('Choose a memory workspace.');
  } finally {
    admission.cancel();
  }
}

function field(request: Record<string, unknown>, key: string): string {
  if (typeof request[key] !== 'string')
    throw new Error('Invalid memory request.');
  return request[key];
}

/**
 * Derives the caller descriptor for `local-memory:list-snapshots` synchronously
 * on handler entry (before any async work). Refuses with
 * `canopyPermissionDeniedError` when the handler has been closed or the sender
 * is not on its current live main frame (matching `deriveDesktopIpcCaller` and
 * `deriveRemoteBridgeCaller`). Only a verified local app window
 * (`isLocalAppSurface`, never a Remote Control bridge) receives an
 * `electron-web-contents:` client id so `core.memory.snapshot.list` routes
 * device-local reads through the daemon seam (CAN-9056, CAN-8983); remote
 * bridge and other live main-frame callers stay in-process via the dispatcher.
 */
function snapshotListCaller(
  event: IpcMainInvokeEvent,
  isLocalAppSurface: ((contents: WebContents) => boolean) | undefined,
  closed: boolean,
): CanopyCallerDescriptor {
  const { sender, senderFrame } = event;
  if (closed || !isCurrentDesktopMainFrame(sender, senderFrame)) {
    throw canopyPermissionDeniedError('Untrusted desktop IPC sender.');
  }
  const controllerDeviceId = resolveRemoteBridgeSender(sender);
  if (controllerDeviceId !== null) {
    return remoteBridgeCaller({ controllerDeviceId, bridgeId: sender.id }, [
      MEMORY_GRANTS.read,
    ]);
  }
  const isProvenLocalWindow = isLocalAppSurface?.(sender) === true;
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: isProvenLocalWindow
      ? `electron-web-contents:${sender.id}`
      : 'ipc-local-memory',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [MEMORY_GRANTS.read],
  };
}

/**
 * Lists memory snapshots for a user or workspace target through
 * `core.memory.snapshot.list` on the desktop runtime dispatcher, wrapping the
 * legacy `LocalMemorySnapshotSummary[]` IPC projection around the canonical
 * response (CAN-9913 PR 7.9e). Refuses with `canopyUnavailableError()` when
 * no runtime is accepting calls.
 */
async function listLocalMemorySnapshotsForIpc(
  target: MemoryTarget,
  caller: CanopyCallerDescriptor,
): Promise<LocalMemorySnapshotSummary[]> {
  const dispatcher = getActiveDesktopRuntimeIfAccepting();
  if (dispatcher === null) throw canopyUnavailableError();
  const result = await dispatcher.query(
    'core.memory.snapshot.list',
    { target },
    { caller },
  );
  return result.snapshots.map((snapshot) => ({
    id: snapshot.snapshotId,
    createdAt: snapshot.createdAt,
    reason: snapshot.reason,
    topicCount: snapshot.topicCount,
  }));
}

/**
 * CAN-9910 M-1 (Ruling 06:42 OQ-2): consolidate, rebuild and restore run on
 * core-daemon only, for every sender; an outage or older build refuses.
 */
function daemonOnly(): Promise<never> {
  return Promise.reject(
    canopyUnavailableError("The app's background service is unavailable.", {
      kind: 'never',
    }),
  );
}

/**
 * A Remote Control bridge never retries a memory write outage: a latched or
 * unreachable daemon refuses it as unavailable, never (CAN-9910 M-1). A
 * window on this computer keeps the route's retry advice.
 */
async function bridgeOutageFinal<T>(
  event: IpcMainInvokeEvent,
  write: () => Promise<T>,
): Promise<T> {
  const bridge = resolveRemoteBridgeSender(event.sender) !== null;
  try {
    return await write();
  } catch (error) {
    const payload =
      error instanceof Error
        ? (error as { payload?: { kind?: string; message?: string } }).payload
        : undefined;
    if (bridge && payload?.kind === 'unavailable')
      throw canopyUnavailableError(payload.message, { kind: 'never' });
    throw error;
  }
}

export function registerLocalMemoryHandlers(
  isLocalAppSurface?: (contents: WebContents) => boolean,
): () => void {
  let closed = false;
  function isAllowedBotSender(event: IpcMainInvokeEvent): boolean {
    const { sender, senderFrame } = event;
    return (
      !closed &&
      !sender.isDestroyed() &&
      Boolean(senderFrame) &&
      senderFrame === sender.mainFrame &&
      isLocalAppSurface?.(sender) === true &&
      resolveRemoteBridgeSender(sender) === null
    );
  }

  function requestScope(
    event: IpcMainInvokeEvent,
    value: unknown,
  ): Promise<LocalMemoryScopeRequest> {
    return scopeRequest(value, () => isAllowedBotSender(event));
  }

  let botsEnabled =
    isLocalAppSurface !== undefined && isBotsExperimentEnabled();
  const unsubscribe = isLocalAppSurface
    ? getLabsExperimentsService().onSnapshotChanged((snapshot): void => {
        const wasEnabled = botsEnabled;
        botsEnabled =
          snapshot.ready &&
          snapshot.experiments.some(
            (entry) => entry.id === 'bots' && entry.enabled,
          );
        if (wasEnabled && !botsEnabled) releaseBotWatches();
      })
    : undefined;

  registerIpcHandler<[unknown], LocalMemoryFileSummary[]>(
    IPC_CHANNELS.localMemoryList,
    async (event, value) => {
      const scope = await requestScope(event, value);
      // The daemon answers each file's advisory usage (revision 2).
      const route = explorerRoute(event, scope, () =>
        localMemoryStore.listDocuments(scope).then((f) => ({ files: f })),
      );
      const { files } = await listMemoryDocumentsInDaemon(
        scopeToExplorerTarget(scope),
        route.inProcess,
        route.failClosed,
      );
      if (scope.scope === 'bot') await requestScope(event, scope);
      return files;
    },
  );
  registerIpcHandler<[unknown], LocalMemoryDocument>(
    IPC_CHANNELS.localMemoryRead,
    async (event, value) => {
      const scope = await requestScope(event, value);
      const fileKey = field(record(value), 'fileKey');
      const route = explorerRoute(event, scope, () =>
        localMemoryStore.readDocument(scope, fileKey),
      );
      const document = await readMemoryDocumentInDaemon(
        scopeToExplorerTarget(scope),
        fileKey,
        route.inProcess,
        route.failClosed,
      );
      if (scope.scope === 'bot') await requestScope(event, scope);
      return document;
    },
  );
  registerIpcHandler<[unknown], LocalMemoryDocument>(
    IPC_CHANNELS.localMemoryUpdateItem,
    async (event, value) => {
      const scope = await requestScope(event, value);
      const request = record(value);
      if (scope.scope !== 'bot') await localMemoryRoutingSettled();
      const route = explorerRoute(event, scope, () =>
        localMemoryStore.mutateItem(scope, {
          fileKey: field(request, 'fileKey'),
          itemId: field(request, 'itemId'),
          revision: field(request, 'revision'),
          text: field(request, 'text'),
        }),
      );
      const result = await updateMemoryItemInDaemon(
        scopeToExplorerTarget(scope),
        {
          fileKey: field(request, 'fileKey'),
          itemId: field(request, 'itemId'),
          revision: field(request, 'revision'),
          text: field(request, 'text'),
          idempotencyKey: randomUUID(),
        },
        route.inProcess,
        route.failClosed,
      );
      if (scope.scope === 'bot') await requestScope(event, scope);
      broadcastLocalMemoryChanged(scope);
      return result;
    },
  );
  registerIpcHandler<[unknown], LocalMemoryDocument>(
    IPC_CHANNELS.localMemoryDeleteItem,
    async (event, value) => {
      const scope = await requestScope(event, value);
      const request = record(value);
      if (scope.scope !== 'bot') await localMemoryRoutingSettled();
      const route = explorerRoute(event, scope, () =>
        localMemoryStore.mutateItem(scope, {
          fileKey: field(request, 'fileKey'),
          itemId: field(request, 'itemId'),
          revision: field(request, 'revision'),
        }),
      );
      const result = await deleteMemoryItemInDaemon(
        scopeToExplorerTarget(scope),
        {
          fileKey: field(request, 'fileKey'),
          itemId: field(request, 'itemId'),
          revision: field(request, 'revision'),
          idempotencyKey: randomUUID(),
        },
        route.inProcess,
        route.failClosed,
      );
      if (scope.scope === 'bot') await requestScope(event, scope);
      broadcastLocalMemoryChanged(scope);
      return result;
    },
  );
  registerIpcHandler<[unknown], LocalMemoryDocument>(
    IPC_CHANNELS.localMemoryUpdateFile,
    async (event, value) => {
      const scope = await requestScope(event, value);
      const request = record(value);
      const fileKey = field(request, 'fileKey');
      const revision = field(request, 'revision');
      const body = field(request, 'body');
      const title =
        request.title !== undefined ? field(request, 'title') : undefined;
      if (scope.scope !== 'bot') await localMemoryRoutingSettled();
      const route = explorerRoute(event, scope, () =>
        localMemoryStore.writeDocument(scope, {
          fileKey,
          revision,
          body,
          ...(title !== undefined ? { title } : {}),
        }),
      );
      const result = await writeMemoryDocumentInDaemon(
        scopeToExplorerTarget(scope),
        {
          fileKey,
          revision,
          body,
          ...(title !== undefined ? { title } : {}),
          idempotencyKey: randomUUID(),
        },
        route.inProcess,
        route.failClosed,
      );
      if (scope.scope === 'bot') await requestScope(event, scope);
      broadcastLocalMemoryChanged(scope);
      return result;
    },
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.localMemoryDeleteFile,
    async (event, value) => {
      const scope = await requestScope(event, value);
      const request = record(value);
      const fileKey = field(request, 'fileKey');
      const revision = field(request, 'revision');
      if (scope.scope !== 'bot') await localMemoryRoutingSettled();
      const route = explorerRoute(event, scope, () =>
        localMemoryStore.deleteDocument(scope, { fileKey, revision }),
      );
      await deleteMemoryDocumentInDaemon(
        scopeToExplorerTarget(scope),
        { fileKey, revision, idempotencyKey: randomUUID() },
        route.inProcess,
        route.failClosed,
      );
      if (scope.scope === 'bot') await requestScope(event, scope);
      broadcastLocalMemoryChanged(scope);
    },
  );
  // The daemon reads every scope's status, its own runs included
  // (CAN-9910 PR2). Main overlays only the in-memory tracker of runs it
  // still starts itself (its background scheduler, CAN-4172).
  const statusOf = async (
    event: IpcMainInvokeEvent,
    scope: LocalMemoryScopeRequest,
  ): Promise<LocalMemoryConsolidationStatus> => {
    if (scope.scope !== 'bot') await localMemoryRoutingSettled();
    return localMemoryStore.consolidationStatus(
      scope,
      (inProcess): Promise<MemoryConsolidationStatusGetResult> => {
        const route = explorerRoute(event, scope, inProcess);
        return readMemoryConsolidationStatusInDaemon(
          scopeToExplorerTarget(scope),
          isAccountReplica(scope),
          route.inProcess,
          route.failClosed,
        );
      },
    );
  };
  registerIpcHandler<[unknown], LocalMemoryConsolidationStatus>(
    IPC_CHANNELS.localMemoryConsolidationStatus,
    async (event, value) => {
      const scope = await requestScope(event, value);
      const status = await statusOf(event, scope);
      if (scope.scope === 'bot') await requestScope(event, scope);
      return status;
    },
  );
  // Every scope consolidates on the daemon only, for every sender (CAN-9910
  // PR2, M-1). Main holds its tracker across the call against its own
  // scheduler (CAN-4172) and reads no replica file. A Bot is admitted again
  // after the reply.
  const runInDaemonWithLock = async <T, D>(
    event: IpcMainInvokeEvent,
    scope: LocalMemoryScopeRequest,
    kind: 'consolidation' | 'rebuild',
    onBusy: () => Promise<T>,
    callDaemon: (
      target: ExplorerMemoryTarget,
      localDir: string | null,
    ) => Promise<D>,
    fromDaemon: (value: D) => T,
  ): Promise<T> =>
    bridgeOutageFinal(event, async () => {
      if (scope.scope !== 'bot') await localMemoryRoutingSettled();
      const { dir: scopeDir } = localMemoryStore.resolve(scope);
      const replica = isAccountReplica(scope);
      if (!beginLocalMemoryConsolidationRun(scopeDir, kind)) return onBusy();
      try {
        const result = await callDaemon(
          scopeToExplorerTarget(scope),
          replica ? null : scopeDir,
        );
        broadcastLocalMemoryChanged(scope);
        if (scope.scope === 'bot') await requestScope(event, scope);
        return fromDaemon(result);
      } finally {
        endLocalMemoryConsolidationRun(scopeDir);
      }
    });
  registerIpcHandler<[unknown], LocalMemoryConsolidationStatus>(
    IPC_CHANNELS.localMemoryConsolidate,
    async (event, value) => {
      const scope = await requestScope(event, value);
      return runInDaemonWithLock(
        event,
        scope,
        'consolidation',
        () => statusOf(event, scope),
        (target, localDir) =>
          consolidateMemoryInDaemon(
            target,
            { idempotencyKey: randomUUID(), replica: localDir === null },
            daemonOnly,
            true,
          ),
        (result) => ({ ...result, rebuilding: false }),
      );
    },
  );
  registerIpcHandler<[unknown], LocalMemoryRebuildResponse>(
    IPC_CHANNELS.localMemoryRebuild,
    async (event, value) => {
      const scope = await requestScope(event, value);
      return runInDaemonWithLock(
        event,
        scope,
        'rebuild',
        async (): Promise<LocalMemoryRebuildResponse> => ({
          rebuild: {
            status: 'skipped',
            reason: 'already-running',
            snapshotId: null,
            restoredInboxNotes: 0,
            restoredImports: 0,
            runs: 0,
          },
          status: await statusOf(event, scope),
        }),
        // A replica's rebuild is skipped before any revision check.
        async (target, localDir) =>
          rebuildMemoryInDaemon(
            target,
            {
              expectedRevision: memoryReplacementRevision(
                localDir === null
                  ? []
                  : await listMemoryReplacementFiles(localDir),
              ),
              idempotencyKey: randomUUID(),
              replica: localDir === null,
            },
            daemonOnly,
            true,
          ),
        ({ consolidation, reason, ...rest }) => ({
          rebuild: { ...rest, ...(reason !== null ? { reason } : {}) },
          status: { ...consolidation, rebuilding: false },
        }),
      );
    },
  );
  registerIpcHandler<[unknown], LocalMemorySnapshotSummary[]>(
    IPC_CHANNELS.localMemoryListSnapshots,
    async (event, value) => {
      const shape = scopeRequestShape(value);
      if (shape.scope === 'bot') {
        const scope = await requestScope(event, value);
        if (!shouldUseDaemonExplorer(scope))
          return localMemoryStore.listSnapshots(scope);
        const { snapshots } = await listBotMemorySnapshotsInDaemon(
          { scope: 'bot', botId: shape.botId },
          async () => ({
            revision: '',
            snapshots: (await localMemoryStore.listSnapshots(scope)).map(
              (snapshot) => ({
                snapshotId: snapshot.id,
                createdAt: snapshot.createdAt,
                reason: snapshot.reason,
                topicCount: snapshot.topicCount,
              }),
            ),
          }),
          failsClosed(event),
        );
        await requestScope(event, scope);
        return snapshots.map((snapshot) => ({
          id: snapshot.snapshotId,
          createdAt: snapshot.createdAt,
          reason: snapshot.reason,
          topicCount: snapshot.topicCount,
        }));
      }
      const caller = snapshotListCaller(event, isLocalAppSurface, closed);
      return listLocalMemorySnapshotsForIpc(shape, caller);
    },
  );
  registerIpcHandler<[unknown], LocalMemorySnapshotRestoreResponse>(
    IPC_CHANNELS.localMemoryRestoreSnapshot,
    (event, value) =>
      bridgeOutageFinal<LocalMemorySnapshotRestoreResponse>(event, async () => {
        const scope = await requestScope(event, value);
        const snapshotId = field(record(value), 'snapshotId');
        if (scope.scope !== 'bot') await localMemoryRoutingSettled();
        // CAN-9910 M2a: daemon path for device-local scopes, Bot included;
        // PR1: an account replica too. M-1: the daemon only, for every sender.
        const replica = isAccountReplica(scope);
        const { dir: scopeDir } = localMemoryStore.resolve(scope);
        const target = scopeToExplorerTarget(scope);
        // One reservation covers the revision read and the daemon write, so
        // no local run starts in between.
        if (!beginLocalMemoryConsolidationRun(scopeDir, 'restore')) {
          return {
            status: 'skipped',
            reason: 'already-running',
            previousSnapshotId: null,
          };
        }
        try {
          // Settings asks to restore what is there now, so the revision is
          // the scope's revision under this reservation; the daemon checks it
          // again under the scope's write lock before it writes.
          // A legacy scope's pending backfill would change the revision once
          // the daemon takes the write lock; run it first.
          const readRevision = async (): Promise<string> => {
            // A replica's revision is the daemon's to read; main never
            // backfills or lists a replica folder itself.
            if (replica && scope.scope !== 'bot')
              return (
                await listMemorySnapshotsInDaemon(
                  scope.scope === 'user'
                    ? { scope: 'user' }
                    : { scope: 'workspace', workspaceId: scope.workspaceId },
                  replicaInProcessRefused,
                )
              ).revision;
            await backfillMemoryScopeBeforeRead(scopeDir);
            return memoryReplacementRevision(
              await listMemoryReplacementFiles(scopeDir, getDataDir()),
            );
          };
          // A Bot's backfill writes under the scope lock: only while admitted,
          // and only inside the Bot's own folder.
          const expectedRevision =
            scope.scope === 'bot'
              ? await admittedBotScopeRead(scope.botId, scopeDir, readRevision)
              : await readRevision();
          const result = await restoreMemorySnapshotInDaemon(
            target,
            { snapshotId, expectedRevision, idempotencyKey: randomUUID() },
            daemonOnly,
            true,
          );
          if (scope.scope === 'bot') await requestScope(event, scope);
          broadcastLocalMemoryChanged(scope);
          return {
            status: result.status,
            previousSnapshotId: result.previousSnapshotId,
          };
        } finally {
          endLocalMemoryConsolidationRun(scopeDir);
        }
      }),
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.localMemoryWatch,
    async (event, value): Promise<void> => {
      const scope = scopeRequestShape(value);
      if (scope.scope === 'bot') {
        await watchBotScope(scope, event.sender, () =>
          isAllowedBotSender(event),
        );
        return;
      }
      const scopeDir = localMemoryStore.resolve(scope).dir;
      watchLocalMemoryScope(scope, scopeDir, event.sender);
    },
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.localMemoryUnwatch,
    (event, value): Promise<void> =>
      new Promise<void>((complete) => {
        const scope = scopeRequestShape(value);
        if (scope.scope === 'bot' && !isAllowedBotSender(event))
          throw new Error('Choose a memory workspace.');
        if (
          scope.scope !== 'bot' ||
          !cancelOnePendingBotWatch(scope, event.sender.id)
        ) {
          unwatchLocalMemoryScope(scope, event.sender.id);
        }
        complete();
      }),
  );
  return (): void => {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    if (isLocalAppSurface) releaseBotWatches();
  };
}
