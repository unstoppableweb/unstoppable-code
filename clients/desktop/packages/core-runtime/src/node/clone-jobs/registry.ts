import { rm } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  CORE_CLONE_JOB_GRANTS,
  CORE_CLONE_JOB_INSTRUCTION_DEFINITIONS,
  CORE_CLONE_JOB_QUERY_DEFINITIONS,
  CORE_CLONE_JOB_STREAM_DEFINITIONS,
  type CanopyGrantName,
  type CoreCloneJobBackgroundParams,
  type CoreCloneJobCancelParams,
  type CoreCloneJobDismissParams,
  type CoreCloneJobPhase,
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
}

interface CloneJobEntry {
  snapshot: CoreCloneJobSnapshot;
  controller: AbortController;
  settled: Promise<void>;
  cancelRequested?: boolean;
  releaseRemovedDestination?: () => Promise<void>;
}

const DEFAULT_PROGRESS_THROTTLE_MS = 250;
const SHUTDOWN_TIMEOUT_MS = 5_000;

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

function redactRemoteUrlCredentials(remoteUrl: string): string {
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
 * (CAN-9912; desktop IPC wiring follows #14696/#14443).
 */
export class DaemonCloneJobRegistry {
  private readonly jobs = new Map<string, CloneJobEntry>();
  private readonly listeners = new Set<DaemonCloneJobsListener>();
  private readonly removeDirectory: (path: string) => Promise<void>;
  private readonly now: () => number;
  private readonly progressThrottleMs: number;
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
    const controller = new AbortController();
    let markSettled: () => void = () => undefined;
    const entry: CloneJobEntry = {
      controller,
      settled: new Promise<void>((resolve) => {
        markSettled = resolve;
      }),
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

  background(id: string): boolean {
    const entry = this.jobs.get(id);
    if (!entry || entry.snapshot.status !== 'running') return false;
    entry.snapshot.background = true;
    this.flush();
    return true;
  }

  async cancel(id: string): Promise<void> {
    const entry = this.jobs.get(id);
    if (
      !entry ||
      entry.snapshot.status !== 'running' ||
      !entry.snapshot.cancellable
    ) {
      return;
    }
    entry.snapshot.status = 'cancelling';
    entry.snapshot.cancellable = false;
    entry.snapshot.throughput = null;
    entry.cancelRequested = true;
    this.flush();
    entry.controller.abort();
    await entry.settled;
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

/**
 * RuntimeModule serving `core.cloneJob.{list,background,cancel,dismiss,events}`
 * on core-daemon (CAN-9912; desktop wiring follows #14696/#14443).
 */
export function createCoreCloneJobModule(
  options: CoreCloneJobModuleOptions = {},
): RuntimeModule {
  const registry =
    options.registry ?? new DaemonCloneJobRegistry(options.registryOptions);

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
          return { backgrounded: registry.background(params.jobId) };
        },
        'core.cloneJob.cancel': async (
          params: CoreCloneJobCancelParams,
          context: CanopyHandlerContext,
        ) => {
          assertDesktopPeer(context, CORE_CLONE_JOB_GRANTS.write);
          if (!isValidId(params.jobId)) throw invalidArgument('Invalid jobId');
          await registry.cancel(params.jobId);
          return { cancelled: true as const };
        },
        'core.cloneJob.dismiss': (
          params: CoreCloneJobDismissParams,
          context: CanopyHandlerContext,
        ) => {
          assertDesktopPeer(context, CORE_CLONE_JOB_GRANTS.write);
          if (!isValidId(params.jobId)) throw invalidArgument('Invalid jobId');
          return { dismissed: registry.dismiss(params.jobId) };
        },
      },
      streams: {
        'core.cloneJob.events': (_params, context, sink) => {
          assertDesktopPeer(context, CORE_CLONE_JOB_GRANTS.read);
          const unsubscribe = registry.subscribe((jobs) => {
            if (sink.emit({ jobs }) === null) unsubscribe();
          });
          return Promise.resolve(unsubscribe);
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
