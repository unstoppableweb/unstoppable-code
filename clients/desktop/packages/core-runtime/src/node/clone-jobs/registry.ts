import { rm } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  CORE_CLONE_JOB_GRANTS,
  CORE_CLONE_JOB_INSTRUCTION_DEFINITIONS,
  CORE_CLONE_JOB_LIST_MAX,
  CORE_CLONE_JOB_QUERY_DEFINITIONS,
  CORE_CLONE_JOB_STREAM_DEFINITIONS,
  type CanopyGrantName,
  type CoreCloneJobBackgroundParams,
  type CoreCloneJobCancelParams,
  type CoreCloneJobDismissParams,
  type CoreCloneJobPhase,
  type CoreCloneJobReportParams,
  type CoreCloneJobReportResult,
  type CoreCloneJobSnapshot,
} from '@canopy/protocol/canopy-core';
import {
  repositoryCloneErrorMessage,
  repositoryNameFromCloneUrl,
} from '@canopy/protocol/remote-control/shell';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { isValidId } from '../identifiers';

/** Grants issued exclusively to the launching desktop's proven peer. */
export const CORE_CLONE_JOB_CALLER_GRANTS = [
  CORE_CLONE_JOB_GRANTS.read,
  CORE_CLONE_JOB_GRANTS.write,
] as const;

/** All `core.cloneJob.*` operations bound to the caller's client lease. */
export const CORE_CLONE_JOB_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CLONE_JOB_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CLONE_JOB_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_CLONE_JOB_STREAM_DEFINITIONS),
];

export class DaemonCloneCancelledError extends Error {
  constructor() {
    super('Clone cancelled');
    this.name = 'DaemonCloneCancelledError';
  }
}

export interface DaemonCloneProgressUpdate {
  readonly phase: Exclude<CoreCloneJobPhase, 'starting' | 'finishing'>;
  readonly percent: number | null;
  readonly processed: number | null;
  readonly total: number | null;
  readonly received: string | null;
  readonly throughput: string | null;
}

export interface DaemonCloneJobContext {
  readonly signal: AbortSignal;
  readonly setDestination: (
    path: string,
    releaseRemovedDestination?: () => Promise<void>,
  ) => void;
  readonly progress: (update: DaemonCloneProgressUpdate) => void;
  readonly finishing: () => void;
}

export interface DaemonCloneJobRegistryOptions {
  readonly removeDirectory?: (path: string) => Promise<void>;
  readonly now?: () => number;
  readonly progressThrottleMs?: number;
  /**
   * Maximum time `cancel()` waits for a host-tracked (`core.cloneJob.report`)
   * job to settle before marking the unresponsive job failed and resolving.
   */
  readonly hostCancelTimeoutMs?: number;
}

/** Identifies the peer connection/lease that created a host-tracked clone job. */
export interface HostCloneJobOwner {
  readonly clientInstanceId: string;
  readonly leaseId?: string;
}

interface CloneJobEntry {
  snapshot: CoreCloneJobSnapshot;
  controller: AbortController;
  settled: Promise<void>;
  markSettled: () => void;
  cancelRequested?: boolean;
  releaseRemovedDestination?: () => Promise<void>;
  hostTracked?: boolean;
  hostOwner?: HostCloneJobOwner;
}

const DEFAULT_PROGRESS_THROTTLE_MS = 250;
const DEFAULT_HOST_CANCEL_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const HOST_DISCONNECTED_ERROR =
  'The desktop host disconnected before the clone finished.';
const HOST_CANCEL_TIMEOUT_ERROR = 'Clone host did not respond to cancel.';

const PHASE_BANDS: Readonly<
  Record<CoreCloneJobPhase, readonly [number, number]>
> = {
  starting: [0, 0],
  counting: [0, 5],
  compressing: [5, 10],
  receiving: [10, 80],
  resolving: [80, 92],
  checkout: [92, 99],
  finishing: [99, 99],
};

function estimateClonePercent(
  phase: CoreCloneJobPhase,
  phasePercent: number | null,
): number {
  const [start, end] = PHASE_BANDS[phase];
  return start + ((end - start) * (phasePercent ?? 0)) / 100;
}

function redactRemoteUrlCredentialsInText(text: string): string {
  return text.replace(/\b([a-z][a-z\d+.-]*:\/\/)[^\s/?#'"<>]+@/gi, '$1');
}

export function redactRemoteUrlCredentials(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (!url.username && !url.password) return trimmed;
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return redactRemoteUrlCredentialsInText(trimmed);
  }
}

function inferCloneRepoName(remoteUrl: string): string {
  return repositoryNameFromCloneUrl(redactRemoteUrlCredentials(remoteUrl));
}

function awaitSettled(
  settled: Promise<void>,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<'settled' | 'aborted' | 'timed_out'> {
  if (signal?.aborted) return Promise.resolve('aborted');
  return new Promise<'settled' | 'aborted' | 'timed_out'>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: 'settled' | 'aborted' | 'timed_out'): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const onAbort = (): void => finish('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => finish('timed_out'), timeoutMs);
      timer.unref?.();
    }
    void settled.finally(() => finish('settled'));
  });
}

function invalidArgument(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function assertDesktopPeer(
  context: CanopyHandlerContext,
  grant: CanopyGrantName,
): void {
  if (
    !isDesktopPeerCaller(context.caller) ||
    !context.caller.grants.includes(grant)
  ) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Clone job operations are limited to the launching desktop.',
      retry: { kind: 'never' },
    });
  }
}

export type DaemonCloneJobsListener = (jobs: CoreCloneJobSnapshot[]) => void;

/**
 * Portable daemon-side in-memory registry of interactive Add-project clones
 * (CAN-9912). Owns snapshot state, redaction, throttling, cancel coordination,
 * and `core.cloneJob.events` fan-out for both daemon-executed and host-tracked
 * clone jobs.
 */
export class DaemonCloneJobRegistry {
  private readonly jobs = new Map<string, CloneJobEntry>();
  private readonly listeners = new Set<DaemonCloneJobsListener>();
  private readonly removeDirectory: (path: string) => Promise<void>;
  private readonly now: () => number;
  private readonly progressThrottleMs: number;
  private readonly hostCancelTimeoutMs: number;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBroadcastAt = Number.NEGATIVE_INFINITY;

  constructor(options: DaemonCloneJobRegistryOptions = {}) {
    this.removeDirectory =
      options.removeDirectory ??
      ((path: string): Promise<void> =>
        rm(path, { recursive: true, force: true, maxRetries: 3 }));
    this.now = options.now ?? Date.now;
    this.progressThrottleMs =
      options.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS;
    this.hostCancelTimeoutMs =
      options.hostCancelTimeoutMs ?? DEFAULT_HOST_CANCEL_TIMEOUT_MS;
  }

  subscribe(listener: DaemonCloneJobsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(): CoreCloneJobSnapshot[] {
    return Array.from(this.jobs.values()).map((entry) => ({
      ...entry.snapshot,
    }));
  }

  async run<T extends { id: string; name: string }>(
    input: {
      readonly id: string;
      readonly remoteUrl: string;
      readonly preserveDestinationOnFailure?: boolean;
    },
    work: (context: DaemonCloneJobContext) => Promise<T>,
  ): Promise<T> {
    if (this.jobs.has(input.id)) {
      throw new Error('A clone with this id is already running');
    }
    if (this.jobs.size >= CORE_CLONE_JOB_LIST_MAX) {
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'Too many clone jobs are active at once.',
        retry: { kind: 'never' },
      });
    }
    const controller = new AbortController();
    let markSettled: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const entry: CloneJobEntry = {
      controller,
      settled,
      markSettled,
      snapshot: {
        id: input.id,
        repoName: inferCloneRepoName(input.remoteUrl),
        remoteUrl: redactRemoteUrlCredentials(input.remoteUrl),
        destinationPath: null,
        status: 'running',
        phase: 'starting',
        phasePercent: null,
        percent: 0,
        processedCount: null,
        totalCount: null,
        received: null,
        throughput: null,
        startedAt: this.now(),
        background: false,
        cancellable: true,
        workspaceId: null,
        workspaceName: null,
        error: null,
      },
    };
    this.jobs.set(input.id, entry);
    this.flush();
    const snapshot = entry.snapshot;

    try {
      const result = await work({
        signal: controller.signal,
        setDestination: (path, releaseRemovedDestination): void => {
          entry.releaseRemovedDestination = releaseRemovedDestination;
          snapshot.destinationPath = path;
          snapshot.repoName = basename(path);
          this.flush();
        },
        progress: (update): void => {
          if (snapshot.phase === 'finishing') return;
          snapshot.phase = update.phase;
          snapshot.phasePercent = update.percent;
          snapshot.processedCount = update.processed;
          snapshot.totalCount = update.total;
          if (update.received !== null) snapshot.received = update.received;
          if (update.throughput !== null)
            snapshot.throughput = update.throughput;
          snapshot.percent = Math.max(
            snapshot.percent,
            estimateClonePercent(update.phase, update.percent),
          );
          this.scheduleProgressBroadcast();
        },
        finishing: (): void => {
          snapshot.phase = 'finishing';
          snapshot.phasePercent = null;
          snapshot.processedCount = null;
          snapshot.totalCount = null;
          snapshot.throughput = null;
          snapshot.cancellable = false;
          snapshot.percent = Math.max(
            snapshot.percent,
            estimateClonePercent('finishing', null),
          );
          this.flush();
        },
      });
      if (controller.signal.aborted && snapshot.phase !== 'finishing') {
        throw new DaemonCloneCancelledError();
      }
      if (snapshot.background) {
        snapshot.status = 'succeeded';
        snapshot.percent = 100;
        snapshot.cancellable = false;
        snapshot.workspaceId = result.id;
        snapshot.workspaceName = result.name;
      } else {
        this.jobs.delete(input.id);
      }
      this.flush();
      return result;
    } catch (error) {
      const cancelled = controller.signal.aborted;
      if (
        (!input.preserveDestinationOnFailure ||
          (cancelled && entry.cancelRequested === true)) &&
        snapshot.phase !== 'finishing' &&
        snapshot.destinationPath
      ) {
        try {
          await this.removeDirectory(snapshot.destinationPath);
        } catch (cleanupError) {
          const failure =
            cleanupError instanceof Error
              ? cleanupError
              : new Error('Unable to remove the partial checkout');
          snapshot.status = 'failed';
          snapshot.background = true;
          snapshot.cancellable = false;
          snapshot.throughput = null;
          snapshot.error = redactRemoteUrlCredentialsInText(
            `Couldn't remove the incomplete clone at ${snapshot.destinationPath}. Remove it manually.`,
          );
          this.flush();
          throw failure;
        }
        try {
          await entry.releaseRemovedDestination?.();
        } catch {
          // Reservation stays held for launch recovery.
        }
      }
      if (cancelled && snapshot.phase !== 'finishing') {
        this.jobs.delete(input.id);
        this.flush();
        throw new DaemonCloneCancelledError();
      }
      if (snapshot.background) {
        snapshot.status = 'failed';
        snapshot.cancellable = false;
        snapshot.throughput = null;
        snapshot.error = repositoryCloneErrorMessage(error);
      } else {
        this.jobs.delete(input.id);
      }
      this.flush();
      throw error;
    } finally {
      markSettled();
    }
  }

  /**
   * Apply a host-tracked clone lifecycle event (`core.cloneJob.report`),
   * keeping the daemon registry as the single source of truth while the
   * checkout executes on the launching desktop host.
   */
  report(
    params: CoreCloneJobReportParams,
    owner?: HostCloneJobOwner,
  ): CoreCloneJobReportResult {
    if (params.event === 'start') {
      if (this.jobs.has(params.jobId)) {
        throw new CanopyOperationError({
          kind: 'conflict',
          code: 'core.cloneJob.alreadyRunning',
          message: 'A clone with this id is already running',
          retry: { kind: 'never' },
        });
      }
      if (this.jobs.size >= CORE_CLONE_JOB_LIST_MAX) {
        throw new CanopyOperationError({
          kind: 'resource_exhausted',
          message: 'Too many clone jobs are active at once.',
          retry: { kind: 'never' },
        });
      }
      const controller = new AbortController();
      let markSettled: () => void = () => undefined;
      const settled = new Promise<void>((resolve) => {
        markSettled = resolve;
      });
      const entry: CloneJobEntry = {
        controller,
        settled,
        markSettled,
        hostTracked: true,
        ...(owner ? { hostOwner: owner } : {}),
        snapshot: {
          id: params.jobId,
          repoName: inferCloneRepoName(params.remoteUrl),
          remoteUrl: redactRemoteUrlCredentials(params.remoteUrl),
          destinationPath: null,
          status: 'running',
          phase: 'starting',
          phasePercent: null,
          percent: 0,
          processedCount: null,
          totalCount: null,
          received: null,
          throughput: null,
          startedAt: this.now(),
          background: false,
          cancellable: true,
          workspaceId: null,
          workspaceName: null,
          error: null,
        },
      };
      this.jobs.set(params.jobId, entry);
      this.flush();
      return {
        accepted: true,
        status: entry.snapshot.status,
        background: entry.snapshot.background,
        cancelRequested: false,
      };
    }

    const entry = this.jobs.get(params.jobId);
    if (!entry) {
      return {
        accepted: false,
        status: null,
        background: false,
        cancelRequested: false,
      };
    }
    const snapshot = entry.snapshot;

    switch (params.event) {
      case 'destination': {
        if (snapshot.status !== 'running' && snapshot.status !== 'cancelling') {
          return {
            accepted: false,
            status: snapshot.status,
            background: snapshot.background,
            cancelRequested: entry.cancelRequested === true,
          };
        }
        snapshot.destinationPath = params.destinationPath;
        const derivedName = basename(params.destinationPath);
        if (derivedName.length > 0) snapshot.repoName = derivedName;
        this.flush();
        return {
          accepted: true,
          status: snapshot.status,
          background: snapshot.background,
          cancelRequested: entry.cancelRequested === true,
        };
      }
      case 'progress': {
        if (snapshot.status !== 'running' || snapshot.phase === 'finishing') {
          return {
            accepted: false,
            status: snapshot.status,
            background: snapshot.background,
            cancelRequested: entry.cancelRequested === true,
          };
        }
        snapshot.phase = params.phase;
        snapshot.phasePercent = params.percent;
        snapshot.processedCount = params.processed;
        snapshot.totalCount = params.total;
        if (params.received !== null) snapshot.received = params.received;
        if (params.throughput !== null) snapshot.throughput = params.throughput;
        snapshot.percent = Math.max(
          snapshot.percent,
          estimateClonePercent(params.phase, params.percent),
        );
        this.scheduleProgressBroadcast();
        return {
          accepted: true,
          status: snapshot.status,
          background: snapshot.background,
          cancelRequested: entry.cancelRequested === true,
        };
      }
      case 'finishing': {
        if (snapshot.status !== 'running' && snapshot.status !== 'cancelling') {
          return {
            accepted: false,
            status: snapshot.status,
            background: snapshot.background,
            cancelRequested: entry.cancelRequested === true,
          };
        }
        // `finishing` is authoritative even if a cancel raced it: the host
        // already crossed the point of no return into workspace publication.
        const wasCancelling =
          snapshot.status === 'cancelling' || entry.cancelRequested === true;
        snapshot.status = 'running';
        snapshot.phase = 'finishing';
        snapshot.phasePercent = null;
        snapshot.processedCount = null;
        snapshot.totalCount = null;
        snapshot.throughput = null;
        snapshot.cancellable = false;
        snapshot.percent = Math.max(
          snapshot.percent,
          estimateClonePercent('finishing', null),
        );
        entry.cancelRequested = false;
        this.flush();
        if (wasCancelling) {
          entry.markSettled();
        }
        return {
          accepted: true,
          status: snapshot.status,
          background: snapshot.background,
          cancelRequested: false,
        };
      }
      case 'succeed': {
        if (snapshot.status !== 'running' && snapshot.status !== 'cancelling') {
          return {
            accepted: false,
            status: snapshot.status,
            background: snapshot.background,
            cancelRequested: entry.cancelRequested === true,
          };
        }
        entry.cancelRequested = false;
        if (snapshot.background) {
          snapshot.status = 'succeeded';
          snapshot.percent = 100;
          snapshot.cancellable = false;
          snapshot.workspaceId = params.workspaceId;
          snapshot.workspaceName = params.workspaceName;
          snapshot.error = null;
        } else {
          this.jobs.delete(params.jobId);
        }
        this.flush();
        entry.markSettled();
        return {
          accepted: true,
          status: snapshot.background ? 'succeeded' : null,
          background: snapshot.background,
          cancelRequested: false,
        };
      }
      case 'cancel_settled': {
        if (snapshot.status !== 'running' && snapshot.status !== 'cancelling') {
          return {
            accepted: false,
            status: snapshot.status,
            background: snapshot.background,
            cancelRequested: entry.cancelRequested === true,
          };
        }
        if (params.cleanupError !== undefined) {
          snapshot.status = 'failed';
          snapshot.background = true;
          snapshot.cancellable = false;
          snapshot.throughput = null;
          snapshot.error = redactRemoteUrlCredentialsInText(
            params.cleanupError,
          );
          this.flush();
          entry.markSettled();
          return {
            accepted: true,
            status: 'failed',
            background: true,
            cancelRequested: entry.cancelRequested === true,
          };
        }
        this.jobs.delete(params.jobId);
        this.flush();
        entry.markSettled();
        return {
          accepted: true,
          status: null,
          background: false,
          cancelRequested: entry.cancelRequested === true,
        };
      }
      case 'fail': {
        if (snapshot.status !== 'running' && snapshot.status !== 'cancelling') {
          return {
            accepted: false,
            status: snapshot.status,
            background: snapshot.background,
            cancelRequested: entry.cancelRequested === true,
          };
        }
        if (entry.cancelRequested === true && snapshot.phase !== 'finishing') {
          this.jobs.delete(params.jobId);
          this.flush();
          entry.markSettled();
          return {
            accepted: true,
            status: null,
            background: false,
            cancelRequested: true,
          };
        }
        if (snapshot.background) {
          snapshot.status = 'failed';
          snapshot.cancellable = false;
          snapshot.throughput = null;
          snapshot.error = redactRemoteUrlCredentialsInText(params.error);
        } else {
          this.jobs.delete(params.jobId);
        }
        this.flush();
        entry.markSettled();
        return {
          accepted: true,
          status: snapshot.background ? 'failed' : null,
          background: snapshot.background,
          cancelRequested: entry.cancelRequested === true,
        };
      }
    }
  }

  /**
   * Marks active host-tracked jobs owned by a disconnected peer as failed
   * (dismissable) and settles any waiting cancel calls.
   */
  ownerDisconnected(clientInstanceId: string): number {
    let failed = 0;
    for (const entry of this.jobs.values()) {
      if (
        entry.hostOwner?.clientInstanceId === clientInstanceId &&
        this.failOrphanedEntry(entry, HOST_DISCONNECTED_ERROR)
      ) {
        failed += 1;
      }
    }
    if (failed > 0) this.flush();
    return failed;
  }

  /**
   * Marks active host-tracked jobs bound to an ended client lease as failed
   * (dismissable) and settles any waiting cancel calls.
   */
  ownerLeaseEnded(leaseId: string): number {
    let failed = 0;
    for (const entry of this.jobs.values()) {
      if (
        entry.hostOwner?.leaseId === leaseId &&
        this.failOrphanedEntry(entry, HOST_DISCONNECTED_ERROR)
      ) {
        failed += 1;
      }
    }
    if (failed > 0) this.flush();
    return failed;
  }

  /**
   * When the same `clientInstanceId` reconnects under a new unary lease,
   * any active host-tracked jobs bound to its prior lease are orphaned:
   * mark them failed (dismissable) and settle waiting cancels.
   */
  ownerReconnected(owner: HostCloneJobOwner): number {
    if (!owner.leaseId) return 0;
    let failed = 0;
    for (const entry of this.jobs.values()) {
      if (
        entry.hostOwner?.clientInstanceId === owner.clientInstanceId &&
        entry.hostOwner.leaseId !== undefined &&
        entry.hostOwner.leaseId !== owner.leaseId &&
        this.failOrphanedEntry(entry, HOST_DISCONNECTED_ERROR)
      ) {
        failed += 1;
      }
    }
    if (failed > 0) this.flush();
    return failed;
  }

  background(id: string): boolean {
    const entry = this.jobs.get(id);
    if (!entry || entry.snapshot.status !== 'running') return false;
    entry.snapshot.background = true;
    this.flush();
    return true;
  }

  /** The bundled Git worker joins an existing host-tracked job, never creates one. */
  checkout(
    jobId: string,
  ): Pick<DaemonCloneJobContext, 'signal' | 'progress'> | undefined {
    const entry = this.jobs.get(jobId);
    if (
      !entry?.hostTracked ||
      !['running', 'cancelling'].includes(entry.snapshot.status)
    )
      return undefined;
    return {
      signal: entry.controller.signal,
      progress: (update): void => {
        if (this.jobs.get(jobId) === entry)
          this.report({ event: 'progress', jobId, ...update });
      },
    };
  }

  async cancel(id: string, signal?: AbortSignal): Promise<void> {
    const entry = this.jobs.get(id);
    if (!entry) return;
    const timeoutMs = entry.hostTracked ? this.hostCancelTimeoutMs : undefined;
    if (entry.snapshot.status === 'cancelling') {
      const outcome = await awaitSettled(entry.settled, signal, timeoutMs);
      if (
        outcome === 'timed_out' &&
        this.failOrphanedEntry(entry, HOST_CANCEL_TIMEOUT_ERROR)
      ) {
        this.flush();
      }
      return;
    }
    if (entry.snapshot.status !== 'running' || !entry.snapshot.cancellable) {
      return;
    }
    entry.snapshot.status = 'cancelling';
    entry.snapshot.cancellable = false;
    entry.snapshot.throughput = null;
    entry.cancelRequested = true;
    this.flush();
    entry.controller.abort();
    const outcome = await awaitSettled(entry.settled, signal, timeoutMs);
    if (
      outcome === 'timed_out' &&
      this.failOrphanedEntry(entry, HOST_CANCEL_TIMEOUT_ERROR)
    ) {
      this.flush();
    }
  }

  dismiss(id: string): boolean {
    const entry = this.jobs.get(id);
    if (
      !entry ||
      (entry.snapshot.status !== 'succeeded' &&
        entry.snapshot.status !== 'failed')
    ) {
      return false;
    }
    this.jobs.delete(id);
    this.flush();
    return true;
  }

  async shutdown(): Promise<void> {
    const pending = Array.from(this.jobs.values()).filter(
      (entry) =>
        entry.snapshot.status === 'running' ||
        entry.snapshot.status === 'cancelling',
    );
    for (const entry of pending) entry.controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(pending.map((entry) => entry.settled)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
  }

  private failOrphanedEntry(entry: CloneJobEntry, message: string): boolean {
    if (
      this.jobs.get(entry.snapshot.id) !== entry ||
      (entry.snapshot.status !== 'running' &&
        entry.snapshot.status !== 'cancelling')
    ) {
      return false;
    }
    entry.snapshot.status = 'failed';
    entry.snapshot.background = true;
    entry.snapshot.cancellable = false;
    entry.snapshot.throughput = null;
    entry.snapshot.error = message;
    entry.cancelRequested = false;
    entry.markSettled();
    return true;
  }

  private scheduleProgressBroadcast(): void {
    if (this.throttleTimer) return;
    const wait = this.lastBroadcastAt + this.progressThrottleMs - this.now();
    if (wait <= 0) {
      this.flush();
      return;
    }
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null;
      this.flush();
    }, wait);
  }

  private flush(): void {
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    this.lastBroadcastAt = this.now();
    const snapshot = this.list();
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(snapshot);
      } catch {
        // One subscriber failing never breaks other listeners.
      }
    }
  }
}

export interface CoreCloneJobModuleOptions {
  readonly registry?: DaemonCloneJobRegistry;
  readonly registryOptions?: DaemonCloneJobRegistryOptions;
}

function ownerFromContext(context: CanopyHandlerContext): HostCloneJobOwner {
  return {
    clientInstanceId: context.caller.clientInstanceId,
    ...(context.lease ? { leaseId: context.lease.leaseId } : {}),
  };
}

/**
 * RuntimeModule serving
 * `core.cloneJob.{list,background,cancel,dismiss,report,events}` on
 * core-daemon (CAN-9912).
 */
export function createCoreCloneJobModule(
  options: CoreCloneJobModuleOptions = {},
): RuntimeModule {
  const registry =
    options.registry ?? new DaemonCloneJobRegistry(options.registryOptions);
  const eventStreamsByClient = new Map<string, number>();

  const reconcileOwner = (context: CanopyHandlerContext): HostCloneJobOwner => {
    const owner = ownerFromContext(context);
    if (owner.leaseId !== undefined) {
      registry.ownerReconnected(owner);
    }
    return owner;
  };

  return defineRuntimeModule({
    name: 'core.cloneJob',
    plane: 'core',
    definitions: {
      queries: CORE_CLONE_JOB_QUERY_DEFINITIONS,
      instructions: CORE_CLONE_JOB_INSTRUCTION_DEFINITIONS,
      streams: CORE_CLONE_JOB_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.cloneJob.list': (_params, context: CanopyHandlerContext) => {
          assertDesktopPeer(context, CORE_CLONE_JOB_GRANTS.read);
          reconcileOwner(context);
          return { jobs: registry.list() };
        },
      },
      instructions: {
        'core.cloneJob.background': (
          params: CoreCloneJobBackgroundParams,
          context: CanopyHandlerContext,
        ) => {
          assertDesktopPeer(context, CORE_CLONE_JOB_GRANTS.write);
          if (!isValidId(params.jobId)) throw invalidArgument('Invalid jobId');
          reconcileOwner(context);
          return { backgrounded: registry.background(params.jobId) };
        },
        'core.cloneJob.cancel': async (
          params: CoreCloneJobCancelParams,
          context: CanopyHandlerContext,
        ) => {
          assertDesktopPeer(context, CORE_CLONE_JOB_GRANTS.write);
          if (!isValidId(params.jobId)) throw invalidArgument('Invalid jobId');
          reconcileOwner(context);
          await registry.cancel(params.jobId, context.signal);
          return { cancelled: true as const };
        },
        'core.cloneJob.dismiss': (
          params: CoreCloneJobDismissParams,
          context: CanopyHandlerContext,
        ) => {
          assertDesktopPeer(context, CORE_CLONE_JOB_GRANTS.write);
          if (!isValidId(params.jobId)) throw invalidArgument('Invalid jobId');
          reconcileOwner(context);
          return { dismissed: registry.dismiss(params.jobId) };
        },
        'core.cloneJob.report': (
          params: CoreCloneJobReportParams,
          context: CanopyHandlerContext,
        ) => {
          assertDesktopPeer(context, CORE_CLONE_JOB_GRANTS.write);
          if (!isValidId(params.jobId)) throw invalidArgument('Invalid jobId');
          const owner = reconcileOwner(context);
          return registry.report(params, owner);
        },
      },
      streams: {
        'core.cloneJob.events': (_params, context, sink) => {
          assertDesktopPeer(context, CORE_CLONE_JOB_GRANTS.read);
          const clientInstanceId = context.caller.clientInstanceId;
          eventStreamsByClient.set(
            clientInstanceId,
            (eventStreamsByClient.get(clientInstanceId) ?? 0) + 1,
          );
          let closed = false;
          let unsubscribe = (): void => undefined;
          const onClose = (): void => {
            if (closed) return;
            closed = true;
            unsubscribe();
            const remaining =
              (eventStreamsByClient.get(clientInstanceId) ?? 1) - 1;
            if (remaining <= 0) {
              eventStreamsByClient.delete(clientInstanceId);
              registry.ownerDisconnected(clientInstanceId);
            } else {
              eventStreamsByClient.set(clientInstanceId, remaining);
            }
          };
          unsubscribe = registry.subscribe((jobs) => {
            if (sink.emit({ jobs }) === null) {
              unsubscribe();
              queueMicrotask(onClose);
            }
          });
          return Promise.resolve(onClose);
        },
      },
    },
    services: [
      {
        name: 'core.cloneJob',
        plane: 'core',
        start: (): Promise<void> => Promise.resolve(),
        stop: {
          3: async (): Promise<void> => {
            await registry.shutdown();
          },
        },
      },
    ],
  });
}
