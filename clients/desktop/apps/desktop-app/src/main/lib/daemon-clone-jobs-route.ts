import { rm } from 'node:fs/promises';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  DaemonCloneCancelledError,
  DaemonCloneJobRegistry,
  redactRemoteUrlCredentials,
} from '@canopy/core-runtime/node/clone-jobs/registry';
import {
  CORE_CLONE_JOB_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyGrantName,
  type CoreCloneJobReportParams,
  type CoreCloneJobReportResult,
} from '@canopy/protocol/canopy-core';
import { repositoryCloneErrorMessage } from '@canopy/protocol/remote-control/shell';
import {
  IPC_CHANNELS,
  type CloneJobSnapshot,
} from '@canopy/desktop-shared/types';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  CloneCancelledError,
  type CloneJobContext,
} from '../services/clone-jobs';
import type { GitCloneProgressUpdate } from './git-clone-progress';
import { sendToAllWindows } from './window-send';

/**
 * Electron main's daemon route for interactive Add-project clone jobs
 * (CAN-9912):
 * - `clone-jobs:list` -> `core.cloneJob.list`
 * - `clone-jobs:background` -> `core.cloneJob.background`
 * - `clone-jobs:cancel` -> `core.cloneJob.cancel`
 * - `clone-jobs:dismiss` -> `core.cloneJob.dismiss`
 * - `core.cloneJob.events` stream -> `clone-jobs:changed` renderer broadcast
 *   and host-side cancel signal propagation
 * - `core.cloneJob.report` -> host-tracked clone lifecycle synchronization
 *   while `workspace:add-from-remote` executes checkout work in Electron main
 *
 * Selected on macOS, Linux, and Windows (`win32: true`). When the daemon is
 * unavailable, unadvertised, or refuses a non-proven peer, ephemeral in-memory
 * clone job tracking falls back to the portable `DaemonCloneJobRegistry`
 * in-process while recording reachability.
 */

/** Which hosts track clone jobs on core-daemon. macOS, Linux and Windows. */
export const DAEMON_CLONE_JOBS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const LIST_OPERATION = 'core.cloneJob.list';
const BACKGROUND_OPERATION = 'core.cloneJob.background';
const CANCEL_OPERATION = 'core.cloneJob.cancel';
const DISMISS_OPERATION = 'core.cloneJob.dismiss';
const REPORT_OPERATION = 'core.cloneJob.report';
const EVENTS_OPERATION = 'core.cloneJob.events';
const ALREADY_RUNNING_CODE = 'core.cloneJob.alreadyRunning';
const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';
const SHUTDOWN_TIMEOUT_MS = 5_000;

export interface RunCloneJobInput {
  readonly id: string;
  readonly remoteUrl: string;
  /**
   * Keep a partial checkout when the clone fails or the app shuts down,
   * for recovery. An explicit Cancel still removes it.
   */
  readonly preserveDestinationOnFailure?: boolean;
}

interface ActiveDaemonCloneJob {
  readonly id: string;
  readonly controller: AbortController;
  readonly settled: Promise<void>;
  readonly markSettled: () => void;
  destinationPath: string | null;
  releaseRemovedDestination?: () => Promise<void>;
  finishing: boolean;
  cancelRequested: boolean;
  pendingProgress: GitCloneProgressUpdate | null;
  progressScheduled: boolean;
  queue: Promise<void>;
}

let owner = new AbortController();
let eventsClose: (() => void) | null = null;
let eventsPending: Promise<boolean> | null = null;
let fallbackRegistry: DaemonCloneJobRegistry | null = null;
let fallbackUnsubscribe: (() => void) | null = null;
const activeDaemonJobs = new Map<string, ActiveDaemonCloneJob>();

export function daemonCloneJobForSignal(
  signal: AbortSignal | undefined,
): string | undefined {
  for (const job of activeDaemonJobs.values())
    if (job.controller.signal === signal) return job.id;
  return undefined;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a host the table selects. */
export function selectDaemonCloneJobs(): boolean {
  const platform = hostPlatform();
  return platform !== null && DAEMON_CLONE_JOBS_PLATFORMS[platform] === true;
}

function broadcastCloneJobs(jobs: CloneJobSnapshot[]): void {
  sendToAllWindows(IPC_CHANNELS.cloneJobsChanged, jobs);
}

function removeCloneDirectory(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true, maxRetries: 3 });
}

function getFallbackRegistry(): DaemonCloneJobRegistry {
  if (!fallbackRegistry) {
    fallbackRegistry = new DaemonCloneJobRegistry({
      removeDirectory: removeCloneDirectory,
      now: Date.now,
    });
    fallbackUnsubscribe = fallbackRegistry.subscribe((jobs) => {
      broadcastCloneJobs(jobs);
    });
  }
  return fallbackRegistry;
}

function hasFallbackJob(jobId: string): boolean {
  return (
    fallbackRegistry !== null &&
    fallbackRegistry.list().some((job) => job.id === jobId)
  );
}

function errorPayload(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

function isFallbackRefusal(error: unknown): boolean {
  const payload = errorPayload(error);
  if (!payload) return false;
  if (
    payload.kind === 'capability_unavailable' ||
    payload.kind === 'permission_denied'
  ) {
    return true;
  }
  return (
    payload.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === LEASE_REQUIRED_MESSAGE
  );
}

function triggerLocalCancel(active: ActiveDaemonCloneJob): void {
  if (active.finishing) return;
  active.cancelRequested = true;
  if (!active.controller.signal.aborted) {
    active.controller.abort();
  }
}

async function acquireSession(
  clientInstanceId:
    | 'electron-main:clone-jobs'
    | 'electron-main:clone-jobs-events',
  grants: readonly CanopyGrantName[],
): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('local_repositories', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  try {
    return (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  } catch (error) {
    throw owner.signal.aborted || daemonUnreachableReason(error) !== null
      ? error
      : markUnreachable(error, 'connection_lost');
  }
}

function handleEventsBatch(jobs: CloneJobSnapshot[]): void {
  for (const job of jobs) {
    if (job.status === 'cancelling') {
      const active = activeDaemonJobs.get(job.id);
      if (active && !active.finishing) {
        // Once local `finishing()` has run, workspace publication is past
        // the point of no return, so a racing `cancelling` event is ignored
        // and the daemon reconciles when the `finishing`/`succeed` report lands.
        triggerLocalCancel(active);
      }
    }
  }
  broadcastCloneJobs(jobs);
}

async function ensureCloneJobsEventsStream(): Promise<boolean> {
  if (eventsClose !== null) return true;
  if (eventsPending !== null) return eventsPending;

  const openPromise = (async (): Promise<boolean> => {
    const client = await acquireSession('electron-main:clone-jobs-events', [
      CORE_CLONE_JOB_GRANTS.read,
    ]);
    if (!client.manifest.has('streams', EVENTS_OPERATION)) {
      return false;
    }
    const handle = await client.openStream(EVENTS_OPERATION, { cursor: null });
    if (owner.signal.aborted || client.signal.aborted) {
      handle.close();
      return false;
    }
    let unsubscribe = (): void => undefined;
    const detach = (): void => {
      if (eventsClose === closeStream) {
        eventsClose = null;
      }
      client.signal.removeEventListener('abort', detach);
      unsubscribe();
      handle.close();
    };
    const closeStream = detach;
    client.signal.addEventListener('abort', detach, { once: true });
    unsubscribe = handle.onFrame((frame) => {
      if (frame.kind === 'item') {
        handleEventsBatch(frame.item.jobs);
        return;
      }
      detach();
    });
    eventsClose = closeStream;
    return true;
  })().finally(() => {
    if (eventsPending === openPromise) {
      eventsPending = null;
    }
  });

  eventsPending = openPromise;
  return openPromise;
}

async function drainActiveReportQueues(): Promise<void> {
  if (activeDaemonJobs.size === 0) return;
  await Promise.all(
    Array.from(activeDaemonJobs.values(), (active) =>
      active.queue.catch(() => undefined),
    ),
  );
}

async function sendReportBestEffort(
  session: ElectronDaemonClient,
  params: CoreCloneJobReportParams,
  active?: ActiveDaemonCloneJob,
): Promise<CoreCloneJobReportResult | null> {
  try {
    const result = await session.instruction(REPORT_OPERATION, params);
    if (result.cancelRequested && active && !active.finishing) {
      triggerLocalCancel(active);
    }
    return result;
  } catch {
    // Mid-job report failures never abort or crash the running checkout.
    return null;
  }
}

async function runFallbackCloneJob<T extends { id: string; name: string }>(
  input: RunCloneJobInput,
  work: (context: CloneJobContext) => Promise<T>,
): Promise<T> {
  try {
    return await getFallbackRegistry().run(input, work);
  } catch (error) {
    if (error instanceof DaemonCloneCancelledError) {
      throw new CloneCancelledError();
    }
    throw error;
  }
}

/**
 * Tracks an interactive Add-project clone job in core-daemon where selected
 * and reachable, synchronizing progress/lifecycle via `core.cloneJob.report`
 * and receiving cancel/snapshot broadcasts via `core.cloneJob.events`.
 */
export async function runCloneJobInDaemon<
  T extends { id: string; name: string },
>(
  input: RunCloneJobInput,
  work: (context: CloneJobContext) => Promise<T>,
): Promise<T> {
  if (activeDaemonJobs.has(input.id)) {
    throw new Error('A clone with this id is already running');
  }
  if (!selectDaemonCloneJobs() || getElectronDaemonHealth().isLatched()) {
    return runFallbackCloneJob(input, work);
  }

  let session: ElectronDaemonClient | null = null;
  try {
    const acquired = await acquireSession('electron-main:clone-jobs', [
      CORE_CLONE_JOB_GRANTS.read,
      CORE_CLONE_JOB_GRANTS.write,
    ]);
    if (
      acquired.manifest.has('operations', REPORT_OPERATION) &&
      acquired.manifest.has('operations', LIST_OPERATION) &&
      acquired.manifest.has('operations', BACKGROUND_OPERATION) &&
      acquired.manifest.has('operations', CANCEL_OPERATION) &&
      acquired.manifest.has('operations', DISMISS_OPERATION) &&
      acquired.manifest.has('streams', EVENTS_OPERATION)
    ) {
      const streamReady = await ensureCloneJobsEventsStream();
      if (streamReady) {
        try {
          await acquired.instruction(REPORT_OPERATION, {
            event: 'start',
            jobId: input.id,
            remoteUrl: redactRemoteUrlCredentials(input.remoteUrl),
          });
        } catch (error) {
          throw acquired.signal.aborted && !owner.signal.aborted
            ? markUnreachable(error, 'connection_lost')
            : error;
        }
        session = acquired;
      }
    }
  } catch (error) {
    const payload = errorPayload(error);
    if (payload?.code === ALREADY_RUNNING_CODE) {
      throw new Error('A clone with this id is already running');
    }
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('local_repositories', reason);
      return runFallbackCloneJob(input, work);
    }
    if (isFallbackRefusal(error)) {
      return runFallbackCloneJob(input, work);
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }

  if (session === null) {
    return runFallbackCloneJob(input, work);
  }
  const activeSession = session;

  const controller = new AbortController();
  let markSettled: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => {
    markSettled = resolve;
  });
  const active: ActiveDaemonCloneJob = {
    id: input.id,
    controller,
    settled,
    markSettled,
    destinationPath: null,
    finishing: false,
    cancelRequested: false,
    pendingProgress: null,
    progressScheduled: false,
    queue: Promise.resolve(),
  };
  activeDaemonJobs.set(input.id, active);

  const enqueue = (step: () => Promise<void>): void => {
    active.queue = active.queue.then(step, step);
  };

  try {
    const result = await work({
      signal: controller.signal,
      setDestination: (path, releaseRemovedDestination): void => {
        active.destinationPath = path;
        active.releaseRemovedDestination = releaseRemovedDestination;
        enqueue(async () => {
          await sendReportBestEffort(
            activeSession,
            {
              event: 'destination',
              jobId: input.id,
              destinationPath: path,
            },
            active,
          );
        });
      },
      progress: (update): void => {
        if (active.finishing) return;
        active.pendingProgress = update;
        if (active.progressScheduled) return;
        active.progressScheduled = true;
        enqueue(async () => {
          active.progressScheduled = false;
          const latest = active.pendingProgress;
          active.pendingProgress = null;
          if (!latest || active.finishing || active.controller.signal.aborted) {
            return;
          }
          await sendReportBestEffort(
            activeSession,
            {
              event: 'progress',
              jobId: input.id,
              phase: latest.phase,
              percent: latest.percent,
              processed: latest.processed,
              total: latest.total,
              received: latest.received,
              throughput: latest.throughput,
            },
            active,
          );
        });
      },
      finishing: (): void => {
        if (active.finishing) return;
        active.finishing = true;
        active.pendingProgress = null;
        enqueue(async () => {
          await sendReportBestEffort(
            activeSession,
            {
              event: 'finishing',
              jobId: input.id,
            },
            active,
          );
        });
      },
    });

    await active.queue;
    if (controller.signal.aborted && !active.finishing) {
      throw new CloneCancelledError();
    }
    const succeeded = await sendReportBestEffort(activeSession, {
      event: 'succeed',
      jobId: input.id,
      workspaceId: result.id,
      workspaceName: result.name,
    });
    if (succeeded?.cancelRequested && !active.finishing) {
      active.cancelRequested = true;
      controller.abort();
      throw new CloneCancelledError();
    }
    return result;
  } catch (error) {
    await active.queue;
    const cancelled = controller.signal.aborted;
    if (
      (!input.preserveDestinationOnFailure ||
        (cancelled && active.cancelRequested)) &&
      !active.finishing &&
      active.destinationPath
    ) {
      try {
        await removeCloneDirectory(active.destinationPath);
      } catch (cleanupError) {
        const failure =
          cleanupError instanceof Error
            ? cleanupError
            : new Error('Unable to remove the partial checkout');
        await sendReportBestEffort(activeSession, {
          event: 'cancel_settled',
          jobId: input.id,
          cleanupError: `Couldn't remove the incomplete clone at ${active.destinationPath}. Remove it manually.`,
        });
        throw failure;
      }
      try {
        await active.releaseRemovedDestination?.();
      } catch {
        // The reservation stays held; launch recovery reports it.
      }
    }
    if (cancelled && !active.finishing) {
      await sendReportBestEffort(activeSession, {
        event: 'cancel_settled',
        jobId: input.id,
      });
      throw new CloneCancelledError();
    }
    await sendReportBestEffort(activeSession, {
      event: 'fail',
      jobId: input.id,
      error: repositoryCloneErrorMessage(error),
    });
    throw error;
  } finally {
    activeDaemonJobs.delete(input.id);
    active.markSettled();
  }
}

/**
 * Lists live clone jobs from core-daemon where selected and reachable, else
 * reads the in-process fallback registry.
 */
export async function listCloneJobsInDaemon(): Promise<CloneJobSnapshot[]> {
  await drainActiveReportQueues();
  if (!selectDaemonCloneJobs() || getElectronDaemonHealth().isLatched()) {
    return fallbackRegistry?.list() ?? [];
  }
  try {
    const session = await acquireSession('electron-main:clone-jobs', [
      CORE_CLONE_JOB_GRANTS.read,
      CORE_CLONE_JOB_GRANTS.write,
    ]);
    if (!session.manifest.has('operations', LIST_OPERATION)) {
      return fallbackRegistry?.list() ?? [];
    }
    if (session.manifest.has('streams', EVENTS_OPERATION)) {
      await ensureCloneJobsEventsStream().catch(() => false);
    }
    let jobs: CloneJobSnapshot[];
    try {
      const result = await session.query(LIST_OPERATION, {});
      jobs = result.jobs;
    } catch (error) {
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
    const fallbackJobs = fallbackRegistry?.list() ?? [];
    if (fallbackJobs.length === 0) return jobs;
    const daemonIds = new Set(jobs.map((job) => job.id));
    return [...jobs, ...fallbackJobs.filter((job) => !daemonIds.has(job.id))];
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('local_repositories', reason);
      return fallbackRegistry?.list() ?? [];
    }
    if (isFallbackRefusal(error)) {
      return fallbackRegistry?.list() ?? [];
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/**
 * Marks a running clone job as backgrounded on core-daemon where selected and
 * reachable, else updates the in-process fallback registry.
 */
export async function backgroundCloneJobInDaemon(
  jobId: string,
): Promise<boolean> {
  await drainActiveReportQueues();
  if (hasFallbackJob(jobId)) {
    return getFallbackRegistry().background(jobId);
  }
  if (!selectDaemonCloneJobs() || getElectronDaemonHealth().isLatched()) {
    return fallbackRegistry?.background(jobId) ?? false;
  }
  try {
    const session = await acquireSession('electron-main:clone-jobs', [
      CORE_CLONE_JOB_GRANTS.read,
      CORE_CLONE_JOB_GRANTS.write,
    ]);
    if (!session.manifest.has('operations', BACKGROUND_OPERATION)) {
      return fallbackRegistry?.background(jobId) ?? false;
    }
    if (session.manifest.has('streams', EVENTS_OPERATION)) {
      await ensureCloneJobsEventsStream().catch(() => false);
    }
    try {
      const result = await session.instruction(BACKGROUND_OPERATION, { jobId });
      return result.backgrounded;
    } catch (error) {
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('local_repositories', reason);
      return fallbackRegistry?.background(jobId) ?? false;
    }
    if (isFallbackRefusal(error)) {
      return fallbackRegistry?.background(jobId) ?? false;
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/**
 * Cancels a running clone job via core-daemon where selected and reachable,
 * waiting for cleanup to settle; falls back to aborting any local job if the
 * daemon is unavailable.
 */
export async function cancelCloneJobInDaemon(jobId: string): Promise<void> {
  await drainActiveReportQueues();
  if (hasFallbackJob(jobId)) {
    await getFallbackRegistry().cancel(jobId);
    return;
  }
  const abortLocalIfActive = async (): Promise<void> => {
    const active = activeDaemonJobs.get(jobId);
    if (!active || active.finishing) return;
    triggerLocalCancel(active);
    await active.settled;
  };
  if (!selectDaemonCloneJobs() || getElectronDaemonHealth().isLatched()) {
    await abortLocalIfActive();
    await fallbackRegistry?.cancel(jobId);
    return;
  }
  try {
    const session = await acquireSession('electron-main:clone-jobs', [
      CORE_CLONE_JOB_GRANTS.read,
      CORE_CLONE_JOB_GRANTS.write,
    ]);
    if (!session.manifest.has('operations', CANCEL_OPERATION)) {
      await abortLocalIfActive();
      await fallbackRegistry?.cancel(jobId);
      return;
    }
    if (session.manifest.has('streams', EVENTS_OPERATION)) {
      await ensureCloneJobsEventsStream().catch(() => false);
    }
    try {
      await session.instruction(CANCEL_OPERATION, { jobId });
    } catch (error) {
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
    // If the daemon restarted or failed an orphaned entry while this host's
    // local clone is still running (and not finishing), cancel locally too.
    await abortLocalIfActive();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('local_repositories', reason);
      await abortLocalIfActive();
      await fallbackRegistry?.cancel(jobId);
      return;
    }
    if (isFallbackRefusal(error)) {
      await abortLocalIfActive();
      await fallbackRegistry?.cancel(jobId);
      return;
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/**
 * Dismisses a finished clone job on core-daemon where selected and reachable,
 * else removes it from the in-process fallback registry.
 */
export async function dismissCloneJobInDaemon(jobId: string): Promise<void> {
  await drainActiveReportQueues();
  if (hasFallbackJob(jobId)) {
    getFallbackRegistry().dismiss(jobId);
    return;
  }
  if (!selectDaemonCloneJobs() || getElectronDaemonHealth().isLatched()) {
    fallbackRegistry?.dismiss(jobId);
    return;
  }
  try {
    const session = await acquireSession('electron-main:clone-jobs', [
      CORE_CLONE_JOB_GRANTS.read,
      CORE_CLONE_JOB_GRANTS.write,
    ]);
    if (!session.manifest.has('operations', DISMISS_OPERATION)) {
      fallbackRegistry?.dismiss(jobId);
      return;
    }
    if (session.manifest.has('streams', EVENTS_OPERATION)) {
      await ensureCloneJobsEventsStream().catch(() => false);
    }
    try {
      await session.instruction(DISMISS_OPERATION, { jobId });
    } catch (error) {
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('local_repositories', reason);
      fallbackRegistry?.dismiss(jobId);
      return;
    }
    if (isFallbackRefusal(error)) {
      fallbackRegistry?.dismiss(jobId);
      return;
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/**
 * Aborts every running host-tracked clone (preserving checkouts marked
 * `preserveDestinationOnFailure` for launch recovery), closes the daemon
 * events stream, and shuts down any fallback registry.
 */
export async function shutdownDaemonCloneJobs(): Promise<void> {
  const pending = Array.from(activeDaemonJobs.values());
  for (const active of pending) {
    active.controller.abort();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(pending.map((active) => active.settled)),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
  const close = eventsClose;
  eventsClose = null;
  eventsPending = null;
  close?.();
  await fallbackRegistry?.shutdown();
}

/** Test-only reset for the route's stream, fallback registry, and abort controller. */
export async function resetDaemonCloneJobsForTests(): Promise<void> {
  await shutdownDaemonCloneJobs();
  fallbackUnsubscribe?.();
  fallbackUnsubscribe = null;
  fallbackRegistry = null;
  activeDaemonJobs.clear();
  owner.abort();
  owner = new AbortController();
}
