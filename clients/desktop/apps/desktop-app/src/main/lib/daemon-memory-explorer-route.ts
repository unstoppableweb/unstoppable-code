import { runWithMemoryWriteAdmission } from '@canopy/memory-store/memory-files';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_MEMORY_DOCUMENT_LIST_SCHEMA_REVISION,
  MEMORY_GRANTS,
  type ExplorerMemoryTarget,
  type MemoryConsolidationStatusGetResult,
  type MemoryDocument,
  type MemoryFileSummary,
  type MemorySnapshotListResult,
  type MemorySnapshotRestoreResult,
} from '@canopy/protocol/canopy-core';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { daemonWorktreeReadUnavailable } from '../canopy-runtime/electron-daemon-worktree-access';
import {
  assertBotMemoryAdmitted,
  BotMemoryUnavailableError,
  isBotMemoryAdmitted,
} from '../memory/local/policy';
import {
  isCurrentBotsGateGeneration,
  syncEffectiveBotsGateForDaemon,
} from './daemon-bots-route';
import {
  createDaemonMemorySession,
  explorerInProcess,
  explorerWriteInProcess,
  isLapsedLease,
  memoryRouteHostPlatform,
  servesReplicaRuns,
  toMemoryOperationError,
  type DaemonMemoryRoutePlatforms,
} from './daemon-memory-session';

export { explorerInProcess, explorerWriteInProcess };

export const DAEMON_MEMORY_EXPLORER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_MEMORY_CONSOLIDATION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_MEMORY_SNAPSHOT_RESTORE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const onSession = createDaemonMemorySession(
  'memory_explorer',
  'electron-main:memory-explorer',
  [MEMORY_GRANTS.read, MEMORY_GRANTS.write],
);

function wrapClientError(error: unknown): never {
  throw toMemoryOperationError(error);
}

const beforeSendFallback = Symbol();
const sessionLostBeforeSend = Symbol();

async function withDaemonExplorer<T>(
  call: (
    session: ElectronDaemonClient,
    gate: { botGateGeneration?: string },
  ) => Promise<T>,
  inProcess: () => Promise<T>,
  failClosed: boolean,
  write = false,
  platforms: DaemonMemoryRoutePlatforms = DAEMON_MEMORY_EXPLORER_PLATFORMS,
  explorer?: { target: ExplorerMemoryTarget; operation: string },
): Promise<T> {
  const bot = explorer?.target.scope === 'bot' ? explorer.target : undefined;
  const fallback = async (): Promise<T> => {
    if (!bot) return inProcess();
    await assertBotMemoryAdmitted(bot.botId);
    return runWithMemoryWriteAdmission(
      () => isBotMemoryAdmitted(bot.botId),
      inProcess,
    );
  };
  const platform = memoryRouteHostPlatform();
  if (platform === null || !platforms[platform]) return fallback();
  const health = getElectronDaemonHealth();
  if (health.isLatched()) {
    if (failClosed) throw daemonWorktreeReadUnavailable();
    return fallback();
  }
  let sent = false;
  let botOperationSelected = false;
  let result: T | typeof beforeSendFallback | typeof sessionLostBeforeSend;
  try {
    result = await onSession<
      T | typeof beforeSendFallback | typeof sessionLostBeforeSend
    >(async (session) => {
      sent = true;
      if (bot && explorer) {
        if (!session.manifest.has('operations', explorer.operation))
          return beforeSendFallback;
        botOperationSelected = true;
        const generation = await syncEffectiveBotsGateForDaemon();
        if (!generation) throw new BotMemoryUnavailableError();
        await assertBotMemoryAdmitted(bot.botId);
        if (session.signal.aborted) return sessionLostBeforeSend;
        if (!isCurrentBotsGateGeneration(generation))
          throw new BotMemoryUnavailableError();
        const result = await call(session, { botGateGeneration: generation });
        if (!isCurrentBotsGateGeneration(generation))
          throw new BotMemoryUnavailableError();
        return result;
      }
      return call(session, {});
    });
  } catch (error) {
    if (botOperationSelected) wrapClientError(error);
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      if (
        !bot &&
        write &&
        reason === 'connection_lost' &&
        (sent || !failClosed)
      ) {
        wrapClientError(error);
      }
      health.noteFallback('memory_explorer', reason);
      if (failClosed) throw daemonWorktreeReadUnavailable();
      return fallback();
    }
    if (
      !bot &&
      (write ? explorerWriteInProcess(error) : explorerInProcess(error))
    ) {
      if (failClosed && isLapsedLease(error)) {
        throw daemonWorktreeReadUnavailable();
      }
      return inProcess();
    }
    wrapClientError(error);
  }
  if (result === sessionLostBeforeSend) {
    if (failClosed) throw daemonWorktreeReadUnavailable();
    return fallback();
  }
  return result === beforeSendFallback ? fallback() : result;
}

export async function listMemoryDocumentsInDaemon(
  target: ExplorerMemoryTarget,
  inProcess: () => Promise<{ files: MemoryFileSummary[] }>,
  failClosed: boolean,
): Promise<{ files: MemoryFileSummary[] }> {
  const listDocuments = 'core.memory.document.list';
  return withDaemonExplorer(
    (session, gate) =>
      session.query(listDocuments, {
        target,
        ...gate,
        ...(session.manifest?.schemaRevisions?.get(listDocuments) ===
          CORE_MEMORY_DOCUMENT_LIST_SCHEMA_REVISION && {
          revision: CORE_MEMORY_DOCUMENT_LIST_SCHEMA_REVISION,
        }),
      }),
    inProcess,
    failClosed,
    false,
    DAEMON_MEMORY_EXPLORER_PLATFORMS,
    { target, operation: listDocuments },
  );
}

export async function readMemoryDocumentInDaemon(
  target: ExplorerMemoryTarget,
  fileKey: string,
  inProcess: () => Promise<MemoryDocument>,
  failClosed: boolean,
): Promise<MemoryDocument> {
  const readDocument = 'core.memory.document.read';
  return withDaemonExplorer(
    (session, gate) =>
      session.query(readDocument, { target, fileKey, ...gate }),
    inProcess,
    failClosed,
    false,
    DAEMON_MEMORY_EXPLORER_PLATFORMS,
    { target, operation: readDocument },
  );
}

export async function writeMemoryDocumentInDaemon(
  target: ExplorerMemoryTarget,
  request: {
    fileKey: string;
    revision: string;
    body: string;
    title?: string;
    idempotencyKey: string;
  },
  inProcess: () => Promise<MemoryDocument>,
  failClosed: boolean,
): Promise<MemoryDocument> {
  const writeDocument = 'core.memory.document.write';
  return withDaemonExplorer(
    (session, gate) => {
      const { idempotencyKey, ...params } = request;
      return session.instruction(writeDocument, {
        target,
        ...params,
        ...gate,
        _meta: { idempotencyKey },
      });
    },
    inProcess,
    failClosed,
    true,
    DAEMON_MEMORY_EXPLORER_PLATFORMS,
    { target, operation: writeDocument },
  );
}

export async function deleteMemoryDocumentInDaemon(
  target: ExplorerMemoryTarget,
  request: { fileKey: string; revision: string; idempotencyKey: string },
  inProcess: () => Promise<void>,
  failClosed: boolean,
  assertCanRemove?: () => void,
): Promise<void> {
  const deleteDocument = 'core.memory.document.delete';
  return withDaemonExplorer(
    async (session, gate) => {
      const { idempotencyKey, ...params } = request;
      assertCanRemove?.();
      await session.instruction(deleteDocument, {
        target,
        ...params,
        ...gate,
        _meta: { idempotencyKey },
      });
    },
    inProcess,
    failClosed,
    true,
    DAEMON_MEMORY_EXPLORER_PLATFORMS,
    { target, operation: deleteDocument },
  );
}

export async function updateMemoryItemInDaemon(
  target: ExplorerMemoryTarget,
  request: {
    fileKey: string;
    itemId: string;
    revision: string;
    text: string;
    idempotencyKey: string;
  },
  inProcess: () => Promise<MemoryDocument>,
  failClosed: boolean,
): Promise<MemoryDocument> {
  const updateItem = 'core.memory.item.update';
  return withDaemonExplorer(
    (session, gate) => {
      const { idempotencyKey, ...params } = request;
      return session.instruction(updateItem, {
        target,
        ...params,
        ...gate,
        _meta: { idempotencyKey },
      });
    },
    inProcess,
    failClosed,
    true,
    DAEMON_MEMORY_EXPLORER_PLATFORMS,
    { target, operation: updateItem },
  );
}

export async function deleteMemoryItemInDaemon(
  target: ExplorerMemoryTarget,
  request: {
    fileKey: string;
    itemId: string;
    revision: string;
    idempotencyKey: string;
  },
  inProcess: () => Promise<MemoryDocument>,
  failClosed: boolean,
  assertCanRemove?: () => void,
): Promise<MemoryDocument> {
  const deleteItem = 'core.memory.item.delete';
  return withDaemonExplorer(
    (session, gate) => {
      const { idempotencyKey, ...params } = request;
      assertCanRemove?.();
      return session.instruction(deleteItem, {
        target,
        ...params,
        ...gate,
        _meta: { idempotencyKey },
      });
    },
    inProcess,
    failClosed,
    true,
    DAEMON_MEMORY_EXPLORER_PLATFORMS,
    { target, operation: deleteItem },
  );
}

export async function readMemoryConsolidationStatusInDaemon(
  target: ExplorerMemoryTarget,
  replica: boolean,
  inProcess: () => Promise<MemoryConsolidationStatusGetResult>,
  failClosed: boolean,
): Promise<MemoryConsolidationStatusGetResult> {
  const statusGet = 'core.memory.consolidation.status.get';
  return withDaemonExplorer(
    (session) => {
      if (replica && !servesReplicaRuns(session, statusGet))
        throw daemonWorktreeReadUnavailable();
      return session.query(statusGet, { target });
    },
    inProcess,
    failClosed,
    false,
    DAEMON_MEMORY_CONSOLIDATION_PLATFORMS,
    { target, operation: statusGet },
  );
}

export async function listBotMemorySnapshotsInDaemon(
  target: Extract<ExplorerMemoryTarget, { scope: 'bot' }>,
  inProcess: () => Promise<MemorySnapshotListResult>,
  failClosed: boolean,
): Promise<MemorySnapshotListResult> {
  const snapshotList = 'core.memory.snapshot.list';
  return withDaemonExplorer(
    (session) => session.query(snapshotList, { target }),
    inProcess,
    failClosed,
    false,
    DAEMON_MEMORY_EXPLORER_PLATFORMS,
    { target, operation: snapshotList },
  );
}

export async function restoreMemorySnapshotInDaemon(
  target: ExplorerMemoryTarget,
  request: {
    snapshotId: string;
    expectedRevision: string;
    idempotencyKey: string;
  },
  inProcess: () => Promise<MemorySnapshotRestoreResult>,
): Promise<MemorySnapshotRestoreResult> {
  const snapshotRestore = 'core.memory.snapshot.restore';
  return withDaemonExplorer(
    (session, gate) =>
      session.instruction(snapshotRestore, {
        target,
        ...gate,
        snapshotId: request.snapshotId,
        expectedRevision: request.expectedRevision,
        _meta: { idempotencyKey: request.idempotencyKey },
      }),
    inProcess,
    true,
    true,
    DAEMON_MEMORY_SNAPSHOT_RESTORE_PLATFORMS,
    { target, operation: snapshotRestore },
  );
}
