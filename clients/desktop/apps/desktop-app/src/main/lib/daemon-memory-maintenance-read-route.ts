import { CanopyClientError } from '@canopy/core-client';
import { getObservedCanonicalCodexHome } from '@canopy/execution-engine/node/codex-runtime';
import {
  memoryImportHomesDiffer,
  memoryImportHomesRefusal,
  NON_DEFAULT_MEMORY_IMPORT_HOMES_MESSAGE,
  type MemoryImportHomesDiffer as HomesDiffer,
} from '@canopy/memory-store/import/sources';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  MEMORY_GRANTS,
  MEMORY_IMPORT_AUTOMATIC_GRANT,
  type MemoryImportAutomaticParams,
  type MemoryImportAutomaticResult,
  type MemoryImportExternalResult,
  type MemoryImportSourcesListResult,
  type MemorySnapshotListResult,
  type MemoryTarget,
} from '@canopy/protocol/canopy-core';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
// The shared fail-closed refusal: unavailable, retry the same request.
import { daemonWorktreeReadUnavailable as readUnavailable } from '../canopy-runtime/electron-daemon-worktree-access';
import {
  recordDaemonRoute,
  recordDaemonRouteDecision,
} from '../canopy-runtime/daemon-route-telemetry';
import { isAccountReplicaScope } from '../memory/local/scope-resolver';
import { logMainProcessWarn } from './main-process-logging';
import {
  createDaemonMemorySession,
  isMemoryRoutingRefusal,
  memoryRouteHostPlatform as hostPlatform,
  toMemoryOperationError,
} from './daemon-memory-session';

/**
 * Electron main's memory snapshot list on the daemon (CAN-9056). On a
 * selected host main asks the daemon on its own memory read session; the
 * daemon reads the same device-local folder under the same data root and
 * computes the same revision. The caller decides which reads come here: main's
 * own windows, for memory stored on this device. A host that isn't selected
 * and a read refused by a daemon that doesn't serve it (an attached desktop,
 * refused before the send) read in process. A daemon latched or found
 * unreachable (its host setup included), a session that closes under the
 * read, and a read refused for a lapsed lease fail closed as `unavailable`
 * and read nothing in process (CAN-9913 PR 7.11u). Any other refusal, an
 * unknown project included, is the answer.
 */

/** Which hosts read memory snapshots from the daemon. */
export const DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  // CAN-9905: Windows main is the proven peer of the daemon it spawned
  // (CAN-5771 D19, #13001); an attached desktop is no peer and falls back pre-send.
  win32: true,
};

const onSession = createDaemonMemorySession(
  'memory_reads',
  'electron-main:memory-reads',
  [MEMORY_GRANTS.read],
);

/**
 * Whether a refusal reads in process: a daemon that doesn't serve the read.
 * A lapsed lease (a code-free not_found) throws `unavailable`, retried on a
 * fresh session; any other refusal, an unknown project included, is the
 * answer.
 */
function readsInProcess(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  if (payload?.kind === 'not_found' && !payload.code) throw readUnavailable();
  return (
    payload?.kind === 'capability_unavailable' && !isMemoryRoutingRefusal(error)
  );
}

/** A scope's snapshots and revision: the daemon's answer on a selected host, else `inProcess`. */
export async function listMemorySnapshotsInDaemon(
  target: MemoryTarget,
  inProcess: () => Promise<MemorySnapshotListResult>,
): Promise<MemorySnapshotListResult> {
  const platform = hostPlatform();
  if (platform === null || !DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS[platform])
    return inProcess();
  if (getElectronDaemonHealth().isLatched()) throw readUnavailable();
  try {
    return await onSession((session) =>
      session.query('core.memory.snapshot.list', { target }),
    );
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('memory_reads', reason);
      throw readUnavailable();
    }
    if (readsInProcess(error)) return inProcess();
    throw toMemoryOperationError(error);
  }
}

/*
 * The import source list on the daemon (CAN-9123). The daemon is started
 * with a filtered environment and lists only the default tool homes, so main
 * asks it only where its own homes are those same ones
 * (`memoryImportHomesDiffer`, which reads the environment and sets nothing
 * for a spawn; on Windows, proven by USERPROFILE). Any other home stays in
 * process; its import, which only the daemon runs, is then refused, so a
 * different set of files is never imported. An import refused as changed
 * right after a daemon list keeps the list in process for the rest of the
 * session.
 */

/** The digests the daemon answered lately, which an import may name. */
const daemonDigests: string[] = [];
const DAEMON_DIGESTS_KEPT = 16;
let importSourcesLatched = false;

/** For tests: forget the latch and the digests the daemon answered. */
export function resetMemoryImportSourcesRouteForTests(): void {
  importSourcesLatched = false;
  automaticRefusalLogged = false;
  daemonDigests.length = 0;
}

/** Whether main reads any but the default homes the daemon is limited to. */
function environmentDiffers(
  platform: PlatformOperatingSystem | null,
): HomesDiffer | null {
  return memoryImportHomesDiffer(
    process.env,
    platform === 'win32',
    getObservedCanonicalCodexHome(),
  );
}

/** The files a manual import reads: the daemon's answer when it can't differ, else `inProcess`. */
export function listMemoryImportSourcesInDaemon(
  workspaceId: string | undefined,
  inProcess: () => Promise<MemoryImportSourcesListResult>,
): Promise<MemoryImportSourcesListResult> {
  return recordDaemonRouteDecision('memory_import_sources', async (note) => {
    const platform = hostPlatform();
    if (
      platform === null ||
      DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS[platform] !== true
    ) {
      note('platform');
      return inProcess();
    }
    if (importSourcesLatched) {
      note('sources_changed');
      return inProcess();
    }
    // On Windows, only a home proven to be the daemon's (see above).
    const differs = environmentDiffers(platform);
    if (differs !== null) {
      note(differs.reason);
      return inProcess();
    }
    // Only a list the daemon would answer fails closed.
    if (getElectronDaemonHealth().isLatched()) {
      note('latched');
      throw readUnavailable();
    }
    try {
      const answer = await onSession((session) =>
        session.query(
          'core.memory.import.sources.list',
          workspaceId === undefined ? {} : { workspaceId },
        ),
      );
      daemonDigests.push(answer.digest);
      if (daemonDigests.length > DAEMON_DIGESTS_KEPT) daemonDigests.shift();
      note('served');
      return answer;
    } catch (error) {
      const reason = daemonUnreachableReason(error);
      if (reason !== null) {
        getElectronDaemonHealth().noteFallback('memory_reads', reason);
        note(
          reason === 'host_unavailable' ? 'host_unavailable' : 'unreachable',
        );
        throw readUnavailable();
      }
      if (readsInProcess(error)) {
        // Unavailable: the daemon couldn't prove main's list.
        note('sources_unavailable');
        return inProcess();
      }
      throw toMemoryOperationError(error);
    }
  });
}

/**
 * An import was refused because its files changed since `expectedDigest` was
 * listed. When the daemon answered that list, the lists stay in process for
 * the rest of the session: the daemon's and main's answers may differ.
 */
export function noteMemoryImportSourcesChanged(expectedDigest: string): void {
  if (importSourcesLatched || !daemonDigests.includes(expectedDigest)) return;
  importSourcesLatched = true;
  recordDaemonRoute('memory_import_sources', 'sources_changed');
}

/*
 * The import itself (CAN-9905): core-daemon is its one writer, for a window,
 * the Advisor's agent action and Electron main's own automatic runs alike.
 * Each import is one keyed daemon call; nothing is listed or staged in
 * Electron main, and there is no fallback. A latched or unreachable daemon,
 * or a session that closes under the call, is refused as unavailable; any
 * other refusal is the answer. No source path is ever sent.
 */
const onImportSession = createDaemonMemorySession(
  'memory_reads',
  'electron-main:memory-import',
  [MEMORY_GRANTS.write, MEMORY_IMPORT_AUTOMATIC_GRANT],
);

function isSourcesChanged(error: unknown): boolean {
  return (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.code === 'core.memory.import.sourcesChanged'
  );
}

async function onDaemonImport<T>(
  call: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  if (getElectronDaemonHealth().isLatched()) throw readUnavailable();
  try {
    return await onImportSession(call);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('memory_reads', reason);
      throw readUnavailable();
    }
    throw toMemoryOperationError(error);
  }
}

/**
 * The daemon imports into this device's own folders only. Where the signed-in
 * account's replica holds the user memory or the project's, main refuses
 * before any call, so nothing is staged in either process (CAN-9905).
 */
function assertDeviceLocal(
  workspaceId: string | undefined,
  { user = true }: { user?: boolean } = {},
): void {
  if (
    (user && isAccountReplicaScope({ scope: 'user' })) ||
    (workspaceId !== undefined &&
      isAccountReplicaScope({ scope: 'workspace', workspaceId }))
  )
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        'Memory synced to your account cannot import from other tools on this device yet.',
      retry: { kind: 'never' },
    });
}

/** A confirmed import of the files `expectedSourcesDigest` names. */
export async function importMemoryExternalInDaemon(request: {
  readonly workspaceId?: string;
  readonly expectedSourcesDigest: string;
  readonly idempotencyKey: string;
}): Promise<MemoryImportExternalResult> {
  // Where main lists under other homes than the daemon's, its digest can
  // never match the daemon's list: refuse that plainly, rather than as
  // changed files a new list would not fix.
  if (importHomesRefusal() !== null) throw nonDefaultHomesUnavailable();
  assertDeviceLocal(request.workspaceId);
  try {
    return await onDaemonImport((session) =>
      session.instruction('core.memory.import.external', {
        ...(request.workspaceId === undefined
          ? {}
          : { workspaceId: request.workspaceId }),
        expectedSourcesDigest: request.expectedSourcesDigest,
        _meta: { idempotencyKey: request.idempotencyKey },
      }),
    );
  } catch (error) {
    if (isSourcesChanged(error))
      noteMemoryImportSourcesChanged(request.expectedSourcesDigest);
    throw error;
  }
}

/** An import nobody confirmed file by file: startup, a project, Settings. */
export async function importMemoryAutomaticInDaemon(
  params: MemoryImportAutomaticParams,
): Promise<MemoryImportAutomaticResult> {
  // The daemon reads its default homes only; where main reads others, an
  // automatic run would import files main never names, so none runs.
  const refusal = importHomesRefusal();
  if (refusal !== null) {
    noteAutomaticImportRefused(refusal);
    throw nonDefaultHomesUnavailable();
  }
  // A project opening imports into the project's own memory only.
  assertDeviceLocal('workspaceId' in params ? params.workspaceId : undefined, {
    user: params.trigger !== 'workspace',
  });
  return onDaemonImport((session) =>
    session.instruction('core.memory.import.automatic', params),
  );
}

/** Why an import can't read the folders main would, or null when it can. */
function importHomesRefusal(): HomesDiffer | null {
  return memoryImportHomesRefusal(
    process.env,
    hostPlatform() === 'win32',
    getObservedCanonicalCodexHome(),
  );
}

function nonDefaultHomesUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: NON_DEFAULT_MEMORY_IMPORT_HOMES_MESSAGE,
    retry: { kind: 'never' },
  });
}

/**
 * Startup and project-opening runs have no person waiting on them: their
 * refusal is logged once per session with the setting, its value and the
 * reason, never dropped silently. The path stays in the local log; it is
 * never sent to telemetry. A person's own import shows the reason itself.
 */
let automaticRefusalLogged = false;
function noteAutomaticImportRefused(refusal: HomesDiffer): void {
  if (automaticRefusalLogged) return;
  automaticRefusalLogged = true;
  const value =
    refusal.value === undefined ? 'is not set' : `is ${refusal.value}`;
  logMainProcessWarn(
    `[local-memory] automatic memory import skipped: ${refusal.setting} ${value}. ${NON_DEFAULT_MEMORY_IMPORT_HOMES_MESSAGE}`,
    { setting: refusal.setting, path: refusal.value ?? null },
  );
}
