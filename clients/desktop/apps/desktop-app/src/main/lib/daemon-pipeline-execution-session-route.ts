import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  PIPELINE_EXECUTION_GRANTS,
  type CanopyCallerDescriptor,
  type CorePipelineExecutionSetHiddenResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

// One proven-peer session and shutdown signal for execution reads and writes.
// Visibility writes retain their key across uncertain outcomes.
export const DAEMON_PIPELINE_EXECUTION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Visibility writes select every host and retain the proven-peer capability check. */
export const DAEMON_PIPELINE_EXECUTION_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonPipelineExecutionRoute(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_PIPELINE_EXECUTION_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

const owner = new AbortController();

export function stopDaemonPipelineExecutionRoute(): void {
  getElectronDaemonHealth().setConsumerEnabled('pipelines', false);
  owner.abort();
}

async function openSession(): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:pipeline-executions',
    authorityId,
    interfaceKind: 'desktop',
    grants: [PIPELINE_EXECUTION_GRANTS.read, PIPELINE_EXECUTION_GRANTS.write],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

function isCapabilityUnavailable(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'capability_unavailable';
}

export function isPipelineExecutionNotFound(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found';
}

export function pipelineExecutionErrorCode(error: unknown): string | undefined {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.code;
}

export async function runQueryOnDaemon<T>(
  operation: string,
  run: (session: ElectronDaemonClient) => Promise<T>,
): Promise<
  { readonly served: true; readonly data: T } | { readonly served: false }
> {
  if (!selectDaemonPipelineExecutionRoute()) return { served: false };
  let session: ElectronDaemonClient;
  try {
    session = await openSession();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('pipelines', reason);
      return { served: false };
    }
    throw error;
  }
  if (!session.manifest.has('operations', operation)) return { served: false };
  try {
    const data = await run(session);
    return { served: true, data };
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('pipelines', reason);
      return { served: false };
    }
    if (isCapabilityUnavailable(wrapped)) return { served: false };
    throw wrapped instanceof CanopyClientError
      ? new CanopyOperationError(wrapped.payload, wrapped)
      : wrapped;
  }
}

type DaemonPipelineVisibilityResult =
  | {
      readonly served: true;
      readonly found: true;
      readonly data: CorePipelineExecutionSetHiddenResult;
    }
  | {
      readonly served: true;
      readonly found: false;
      /**
       * The daemon settled the key without writing: no stored run, or the
       * store's owner fence refused because another live process (Electron
       * main for a run it executes) owns the run.
       */
      readonly reason: 'not_found' | 'owned_elsewhere';
    }
  | { readonly served: false };

interface PendingVisibilityWrite {
  readonly hidden: boolean;
  readonly idempotencyKey: string;
}

const pendingVisibilityWrites = new Map<string, PendingVisibilityWrite>();
const visibilityWriteTails = new Map<string, Promise<void>>();

function visibilityOutcomeUnknown(
  pending: PendingVisibilityWrite,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        "Couldn't confirm the workflow visibility change. Refresh before trying again.",
      details: { idempotencyKey: pending.idempotencyKey },
      retry: { kind: 'same_idempotency_key' },
    },
    cause,
  );
}

/**
 * Enclose the complete IPC intent, including ownership selection and local
 * fallback. This queue orders intents from this Electron main only. Across
 * processes, every visibility write (main's and the daemon's) is a
 * read-modify-write of `pipeline-executions/<id>.json` under the store's
 * cross-process execution lock and owner fence, and the daemon refuses a
 * disconnected caller's request under that lock, so a restart cannot let an
 * older daemon request land after a newer local choice. (A live run's own
 * executor saves its in-memory state whole, without merging `hidden`; that
 * gap is recorded in CAN-9910-f12836-execution-visibility.yaml.)
 */
export async function withPipelineExecutionVisibilityWrite<T>(
  executionId: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = visibilityWriteTails.get(executionId) ?? Promise.resolve();
  let release: (() => void) | undefined;
  const completed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => completed);
  visibilityWriteTails.set(executionId, tail);
  await previous;
  try {
    return await run();
  } finally {
    release?.();
    if (visibilityWriteTails.get(executionId) === tail) {
      visibilityWriteTails.delete(executionId);
    }
  }
}

/** Called inside the complete visibility queue; retains uncertain keys across IPC calls. */
export function setPipelineExecutionHiddenInDaemon(
  executionId: string,
  hidden: boolean,
): Promise<DaemonPipelineVisibilityResult> {
  return settlePipelineExecutionVisibility(executionId, hidden);
}

/** Inside the visibility queue, settle older daemon work before a newly local write. */
export async function reconcilePendingPipelineExecutionVisibilityInDaemon(
  executionId: string,
): Promise<void> {
  const pending = pendingVisibilityWrites.get(executionId);
  if (pending) {
    await settlePipelineExecutionVisibility(executionId, pending.hidden, false);
  }
}

async function settlePipelineExecutionVisibility(
  executionId: string,
  hidden: boolean,
  // False when only settling older work before main's own local write.
  dispatchCurrent = true,
): Promise<DaemonPipelineVisibilityResult> {
  const pending = pendingVisibilityWrites.get(executionId);
  const fallback = (): DaemonPipelineVisibilityResult => {
    // An earlier dispatched request may still finish. Neither an unhealthy
    // daemon nor a missing capability permits another writer to bypass it.
    if (pending) throw visibilityOutcomeUnknown(pending);
    return { served: false };
  };
  const platform = hostPlatform();
  if (
    platform === null ||
    !DAEMON_PIPELINE_EXECUTION_WRITE_PLATFORMS[platform] ||
    !selectDaemonPipelineExecutionRoute()
  )
    return fallback();
  let session: ElectronDaemonClient;
  try {
    session = await openSession();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      if (pending) throw visibilityOutcomeUnknown(pending, error);
      getElectronDaemonHealth().noteFallback('pipelines', reason);
      return fallback();
    }
    throw error;
  }
  if (!session.manifest.has('operations', 'core.pipeline.execution.setHidden'))
    return fallback();

  const send = async (
    request: PendingVisibilityWrite,
    reconcile: boolean,
  ): Promise<DaemonPipelineVisibilityResult> => {
    pendingVisibilityWrites.set(executionId, request);
    try {
      const data = await session.instruction(
        'core.pipeline.execution.setHidden',
        {
          executionId,
          hidden: request.hidden,
          _meta: { idempotencyKey: request.idempotencyKey },
        },
      );
      pendingVisibilityWrites.delete(executionId);
      return { served: true, found: true, data };
    } catch (error) {
      const wrapped =
        session.signal.aborted && !owner.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error;
      if (daemonUnreachableReason(wrapped) !== null) {
        throw visibilityOutcomeUnknown(request, wrapped);
      }
      if (isPipelineExecutionNotFound(wrapped)) {
        pendingVisibilityWrites.delete(executionId);
        return { served: true, found: false, reason: 'not_found' };
      }
      if (
        pipelineExecutionErrorCode(wrapped) ===
        'core.pipeline.executionOwnedElsewhere'
      ) {
        // A durable owner_refused receipt: the request installed nothing.
        pendingVisibilityWrites.delete(executionId);
        return { served: true, found: false, reason: 'owned_elsewhere' };
      }
      if (isCapabilityUnavailable(wrapped)) {
        if (reconcile) throw visibilityOutcomeUnknown(request, wrapped);
        pendingVisibilityWrites.delete(executionId);
        return { served: false };
      }
      // Keep the key for all other failures, including incomplete receipts:
      // a later IPC call must settle this request before admitting another.
      throw wrapped instanceof CanopyClientError
        ? new CanopyOperationError(wrapped.payload, wrapped)
        : wrapped;
    }
  };

  if (pending) {
    const settled = await send(pending, true);
    // An owner_refused receipt records who owned the run when the earlier
    // request ran, not now: dispatch the current choice under a fresh key.
    const refusedEarlier =
      dispatchCurrent &&
      settled.served &&
      !settled.found &&
      settled.reason === 'owned_elsewhere';
    if (
      !refusedEarlier &&
      (!settled.served || !settled.found || pending.hidden === hidden)
    ) {
      return settled;
    }
  }
  return send({ hidden, idempotencyKey: randomUUID() }, false);
}
