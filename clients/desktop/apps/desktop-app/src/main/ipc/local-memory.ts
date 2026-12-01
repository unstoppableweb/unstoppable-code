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
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';
import { LOCAL_MEMORY_CHAT_SCOPE_SENTINELS } from '@canopy/desktop-shared/lib/local-memory-scope';
import { isBotsExperimentEnabled } from '../bots/gate';
import { validateId } from '../lib/validation';
import {
  broadcastLocalMemoryChanged,
  dropBotLocalMemoryWatches,
  unwatchLocalMemoryScope,
  watchBotLocalMemoryScope,
  watchLocalMemoryScope,
} from '../memory/local/change-events';
import { localMemoryStore } from '../memory/local/memory-store';
import { resolveLocalMemoryPolicy } from '../memory/local/policy';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { getLabsExperimentsService } from '../services/labs-experiments-runtime';
import { registerIpcHandler } from './register';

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
 * A consolidation the person asked for. The trigger enforces the single-run
 * guard and records the outcome; the answer is the fresh status with the run
 * that just finished layered on top, so a failed state write can never answer
 * with the pre-run outcome. Settings and App Advisor (CAN-6005) both use it.
 */
export async function consolidateLocalMemoryNow(
  scope: LocalMemoryScopeRequest,
): Promise<LocalMemoryConsolidationStatus> {
  const run = await localMemoryStore.consolidateNow(scope);
  const status = await localMemoryStore.consolidationStatus(scope);
  if (!run.recorded) return status;
  const succeeded = run.outcome.result === 'success';
  return {
    ...status,
    lastRunAt: run.finishedAt,
    lastResult: run.outcome.result,
    lastReason: run.outcome.reason ?? null,
    ...(succeeded ? { lastConsolidatedAt: run.finishedAt } : {}),
  };
}

/** Rebuilds a scope's memory from its notes, with the status after. */
export async function rebuildLocalMemory(
  scope: LocalMemoryScopeRequest,
  precondition?: () => Promise<void>,
): Promise<LocalMemoryRebuildResponse> {
  const rebuild = await localMemoryStore.rebuild(scope, precondition);
  const status = await localMemoryStore.consolidationStatus(scope);
  return { rebuild, status };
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
    async (event, value) =>
      localMemoryStore.listDocuments(await requestScope(event, value)),
  );
  registerIpcHandler<[unknown], LocalMemoryDocument>(
    IPC_CHANNELS.localMemoryRead,
    async (event, value) =>
      localMemoryStore.readDocument(
        await requestScope(event, value),
        field(record(value), 'fileKey'),
      ),
  );
  for (const [channel, update] of [
    [IPC_CHANNELS.localMemoryUpdateItem, true],
    [IPC_CHANNELS.localMemoryDeleteItem, false],
  ] as const) {
    registerIpcHandler<[unknown], LocalMemoryDocument>(
      channel,
      async (event, value) => {
        const scope = await requestScope(event, value);
        const request = record(value);
        const result = await localMemoryStore.mutateItem(scope, {
          fileKey: field(request, 'fileKey'),
          itemId: field(request, 'itemId'),
          revision: field(request, 'revision'),
          ...(update ? { text: field(request, 'text') } : {}),
        });
        broadcastLocalMemoryChanged(scope);
        return result;
      },
    );
  }
  registerIpcHandler<[unknown], LocalMemoryDocument>(
    IPC_CHANNELS.localMemoryUpdateFile,
    async (event, value) => {
      const scope = await requestScope(event, value);
      const request = record(value);
      const result = await localMemoryStore.writeDocument(scope, {
        fileKey: field(request, 'fileKey'),
        revision: field(request, 'revision'),
        body: field(request, 'body'),
        ...(request.title === undefined
          ? {}
          : { title: field(request, 'title') }),
      });
      broadcastLocalMemoryChanged(scope);
      return result;
    },
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.localMemoryDeleteFile,
    async (event, value) => {
      const scope = await requestScope(event, value);
      const request = record(value);
      await localMemoryStore.deleteDocument(scope, {
        fileKey: field(request, 'fileKey'),
        revision: field(request, 'revision'),
      });
      broadcastLocalMemoryChanged(scope);
    },
  );
  registerIpcHandler<[unknown], LocalMemoryConsolidationStatus>(
    IPC_CHANNELS.localMemoryConsolidationStatus,
    async (event, value) =>
      localMemoryStore.consolidationStatus(await requestScope(event, value)),
  );
  registerIpcHandler<[unknown], LocalMemoryConsolidationStatus>(
    IPC_CHANNELS.localMemoryConsolidate,
    async (event, value) =>
      consolidateLocalMemoryNow(await requestScope(event, value)),
  );
  registerIpcHandler<[unknown], LocalMemoryRebuildResponse>(
    IPC_CHANNELS.localMemoryRebuild,
    async (event, value) =>
      rebuildLocalMemory(await requestScope(event, value)),
  );
  registerIpcHandler<[unknown], LocalMemorySnapshotSummary[]>(
    IPC_CHANNELS.localMemoryListSnapshots,
    async (event, value) =>
      localMemoryStore.listSnapshots(await requestScope(event, value)),
  );
  registerIpcHandler<[unknown], LocalMemorySnapshotRestoreResponse>(
    IPC_CHANNELS.localMemoryRestoreSnapshot,
    async (event, value) =>
      localMemoryStore.restoreSnapshot(
        await requestScope(event, value),
        field(record(value), 'snapshotId'),
      ),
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
