import { CanopyClientError } from '@canopy/core-client';
import { getObservedCanonicalCodexHome } from '@canopy/execution-engine/node/codex-runtime';
import {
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
import { daemonWorktreeReadUnavailable as readUnavailable } from '../canopy-runtime/electron-daemon-worktree-access';
import { recordDaemonRouteDecision } from '../canopy-runtime/daemon-route-telemetry';
import { isAccountReplicaScope } from '../memory/local/scope-resolver';
import { logMainProcessWarn } from './main-process-logging';
import {
  createDaemonMemorySession,
  isLapsedLease,
  isMemoryRoutingRefusal,
  memoryRouteHostPlatform as hostPlatform,
  toMemoryOperationError,
} from './daemon-memory-session';

export const DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const onSession = createDaemonMemorySession(
  'memory_reads',
  'electron-main:memory-reads',
  [MEMORY_GRANTS.read],
);

function isUnservedRead(error: unknown): boolean {
  return (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.kind === 'capability_unavailable' &&
    !isMemoryRoutingRefusal(error)
  );
}

export async function listMemorySnapshotsInDaemon(
  target: MemoryTarget,
): Promise<MemorySnapshotListResult> {
  const platform = hostPlatform();
  if (platform === null || !DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS[platform])
    throw readUnavailable();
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
    if (isLapsedLease(error) || isUnservedRead(error)) throw readUnavailable();
    throw toMemoryOperationError(error);
  }
}

export function listMemoryImportSourcesInDaemon(
  workspaceId: string | undefined,
): Promise<MemoryImportSourcesListResult> {
  return recordDaemonRouteDecision('memory_import_sources', async (note) => {
    const platform = hostPlatform();
    if (
      platform === null ||
      DAEMON_MEMORY_MAINTENANCE_READ_PLATFORMS[platform] !== true
    ) {
      note('platform');
      throw readUnavailable();
    }
    const refusal = importHomesRefusal();
    if (refusal !== null) {
      note(refusal.reason);
      throw nonDefaultHomesUnavailable();
    }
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
      if (isLapsedLease(error)) throw readUnavailable();
      if (isUnservedRead(error)) note('sources_unavailable');
      throw toMemoryOperationError(error);
    }
  });
}

const onImportSession = createDaemonMemorySession(
  'memory_reads',
  'electron-main:memory-import',
  [MEMORY_GRANTS.write, MEMORY_IMPORT_AUTOMATIC_GRANT],
);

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

export async function importMemoryExternalInDaemon(request: {
  readonly workspaceId?: string;
  readonly expectedSourcesDigest: string;
  readonly idempotencyKey: string;
}): Promise<MemoryImportExternalResult> {
  if (importHomesRefusal() !== null) throw nonDefaultHomesUnavailable();
  assertDeviceLocal(request.workspaceId);
  return onDaemonImport((session) =>
    session.instruction('core.memory.import.external', {
      ...(request.workspaceId === undefined
        ? {}
        : { workspaceId: request.workspaceId }),
      expectedSourcesDigest: request.expectedSourcesDigest,
      _meta: { idempotencyKey: request.idempotencyKey },
    }),
  );
}

export async function importMemoryAutomaticInDaemon(
  params: MemoryImportAutomaticParams,
): Promise<MemoryImportAutomaticResult> {
  const refusal = importHomesRefusal();
  if (refusal !== null) {
    noteAutomaticImportRefused(refusal);
    throw nonDefaultHomesUnavailable();
  }
  assertDeviceLocal('workspaceId' in params ? params.workspaceId : undefined, {
    user: params.trigger !== 'workspace',
  });
  return onDaemonImport((session) =>
    session.instruction('core.memory.import.automatic', params),
  );
}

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
