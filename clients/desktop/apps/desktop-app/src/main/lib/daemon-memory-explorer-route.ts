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

/**
 * Electron main's memory Explorer CRUD on the daemon (CAN-9910 M1a). On a
 * selected host (macOS, Linux and Windows), main asks the daemon on its own
 * memory session; the daemon reads/writes the same device-local folder under
 * the same data root. All six Explorer operations — reads and writes alike —
 * require the desktop-peer grant (peer && window === null), which only the
 * desktop that spawned the daemon holds (on Windows too since CAN-5771 D19).
 * An attached desktop may lack that proof. When its manifest omits the
 * requested operation, main can use its own admitted path before sending.
 * Once sent, a Bot operation is never replayed, even a list or read that
 * could have backfilled legacy notes.
 *
 * This computer's own windows fail closed (CAN-9913 PR 7.11y, `failClosed`):
 * a latched or unreachable daemon, a lost session or a lapsed lease refuses
 * as `unavailable`. A write that may have committed surfaces as is for every
 * sender; Remote Control keeps the in-process fallback (Ruling 19:10).
 */

/**
 * Which hosts use the daemon for memory Explorer CRUD.
 * All six operations require CORE_MEMORY_EXPLORER_CALLER_GRANTS (read + write),
 * admitted only to the desktop peer (peer && window === null). Windows main is
 * that peer since CAN-5771 D19 mints its owner credential on every OS.
 */
export const DAEMON_MEMORY_EXPLORER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Which hosts read memory consolidation status from the daemon (CAN-9910
 * M2a), on the Explorer session and with the Explorer read fallback.
 */
export const DAEMON_MEMORY_CONSOLIDATION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Which hosts restore memory snapshots on the daemon (CAN-9910 M2a), on the
 * Explorer session and with the Explorer write fallback: never replayed in
 * process after a lost reply or a same-key fence.
 */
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

/**
 * One fallback policy for every Explorer call (see above). A Bot call checks
 * the operation it sends, and a delivered Bot refusal is final.
 */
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
    // Both queries and edits can prepare legacy storage under the scope lock.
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
  // Set once the call starts: a session lost before it sent nothing.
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
        // Registry admission can wait for its lock. No await between
        // validating the original acknowledgement and dispatch.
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
    // A gate refusal stays final even if the session closes during sync.
    if (botOperationSelected) wrapClientError(error);
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      // A lost write reply may follow a commit; never replay it in process.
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
      // A lapsed lease (at admission or in flight): refused, never in process.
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
        // Revision 2 carries the advisory usage (CAN-9910 PR1); an attached
        // daemon without it lists the files without usage.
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
): Promise<void> {
  const deleteDocument = 'core.memory.document.delete';
  return withDaemonExplorer(
    async (session, gate) => {
      const { idempotencyKey, ...params } = request;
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
): Promise<MemoryDocument> {
  const deleteItem = 'core.memory.item.delete';
  return withDaemonExplorer(
    (session, gate) => {
      const { idempotencyKey, ...params } = request;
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

/**
 * Reads a scope's consolidation status on the daemon (CAN-9910 M2a). Main
 * overlays its own in-process run trackers on the result.
 */
export async function readMemoryConsolidationStatusInDaemon(
  target: ExplorerMemoryTarget,
  replica: boolean,
  inProcess: () => Promise<MemoryConsolidationStatusGetResult>,
  failClosed: boolean,
): Promise<MemoryConsolidationStatusGetResult> {
  const statusGet = 'core.memory.consolidation.status.get';
  return withDaemonExplorer(
    (session) => {
      // A daemon without revision 2 would read device-local status (PR2).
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

/**
 * Lists a device-local Bot's memory snapshots on the daemon (CAN-9910), on
 * the Explorer session with the Explorer Bot policy: main syncs the Bots gate
 * and admits the Bot before it sends, and a refusal it sent is final. User
 * and project snapshot lists go through main's dispatcher instead.
 */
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

/**
 * Restores a memory snapshot on the daemon (CAN-9910 M2a; Bot scope too). A
 * Bot restore carries the acknowledged gate generation, which the daemon
 * confirms with this owner before each forward commit.
 */
export async function restoreMemorySnapshotInDaemon(
  target: ExplorerMemoryTarget,
  request: {
    snapshotId: string;
    expectedRevision: string;
    idempotencyKey: string;
  },
  inProcess: () => Promise<MemorySnapshotRestoreResult>,
  failClosed: boolean,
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
    failClosed,
    true,
    DAEMON_MEMORY_SNAPSHOT_RESTORE_PLATFORMS,
    { target, operation: snapshotRestore },
  );
}
