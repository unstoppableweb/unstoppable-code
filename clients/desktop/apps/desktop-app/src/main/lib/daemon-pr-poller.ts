import { CanopyClientError } from '@canopy/core-client';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_PULL_REQUEST_POLLER_GRANTS,
  CORE_PULL_REQUEST_POLLER_OWNER_REVISION,
  type CanopyCallerDescriptor,
  type CorePullRequestPollerForegroundSetParamsSchema,
  type CorePullRequestPollerOwnerEvent,
  type CorePullRequestPollerPrStateMutateParamsSchema,
  type CorePullRequestPollerTrackedSyncParamsSchema,
  type CorePullRequestWorktreeStatus,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_PR_POLLER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const EVENTS_OP = 'core.pullRequest.poller.eventsV2';
const SYNC_OP = 'core.pullRequest.poller.tracked.sync';
const FOREGROUND_OP = 'core.pullRequest.poller.foreground.set';
const REFRESH_OP = 'core.pullRequest.poller.refresh';
const CONFIRM_OP = 'core.pullRequest.poller.observed.confirm';
const SETTLE_OP = 'core.pullRequest.poller.prState.settle';

export const PR_POLLER_HANDOVER_TIMINGS = {
  callMs: 10_000,
  lastPollMs: 120_000,
  refreshMs: 180_000,
  firstRetryMs: 5_000,
  longestRetryMs: 300_000,
  longestConnectRetryMs: 60_000,
  steadyAfterMs: 60_000,
};

type DaemonClient = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>['client'];
export type TrackedPrWorktrees = Pick<
  z.input<typeof CorePullRequestPollerTrackedSyncParamsSchema>,
  'workspaces' | 'preserveProjectIds'
>;
type OpenWorktree = Pick<
  z.input<typeof CorePullRequestPollerForegroundSetParamsSchema>,
  'projectId' | 'worktreeId'
>;

export type SavedPrState = Pick<
  z.input<typeof CorePullRequestPollerPrStateMutateParamsSchema>,
  'projectId' | 'worktreeId' | 'repoStorageKey'
>;

export type PrPollerOwner = 'app' | 'changing' | 'daemon';

export interface PrPollerHandoverPorts {
  readonly pause: () => Promise<void>;
  readonly resume: () => void;
  readonly handedOver: () => void;
  readonly tracked: () => {
    readonly key: string;
    readonly params: () => TrackedPrWorktrees;
  } | null;
  readonly openWorktree: () => OpenWorktree;
  readonly receive: (event: CorePullRequestPollerOwnerEvent) => Promise<void>;
}

export type DaemonPrRefresh =
  | {
      readonly handled: true;
      readonly status: CorePullRequestWorktreeStatus | null;
    }
  | { readonly handled: false };

export interface PrPollerHandover {
  owner(): PrPollerOwner;
  settled(): Promise<void>;
  start(): void;
  stop(): void;
  changed(): void;
  refresh(projectId: string, worktreeId: string): Promise<DaemonPrRefresh>;
  lastSaveEnded(target: SavedPrState): Promise<void>;
}

interface Session {
  readonly signal: AbortSignal;
  readonly client: DaemonClient;
  push(): Promise<void>;
  receive(event: CorePullRequestPollerOwnerEvent): void;
  end(error?: unknown): void;
}

class PollerSessionEndedError extends Error {
  constructor() {
    super('core-daemon stopped polling pull requests for this app.');
    this.name = 'PollerSessionEndedError';
  }
}

export function selectDaemonPrPoller(
  platform: PlatformOperatingSystem | null = hostOperatingSystem(),
): boolean {
  return (
    platform !== null &&
    DAEMON_PR_POLLER_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

function offersPolling({ manifest }: DaemonClient): boolean {
  return (
    manifest.has('streams', EVENTS_OP) &&
    [SYNC_OP, FOREGROUND_OP, REFRESH_OP, CONFIRM_OP].every((operation) =>
      manifest.has('operations', operation),
    ) &&
    (manifest.schemaRevisions?.get(EVENTS_OP) ?? 1) >=
      CORE_PULL_REQUEST_POLLER_OWNER_REVISION
  );
}

async function connect(signal: AbortSignal): Promise<DaemonClient | null> {
  const context = await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
    return null;
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:pr-poller-events',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_PULL_REQUEST_POLLER_GRANTS.host],
  };
  const { client } = await getElectronDaemonConnections().get(caller, signal);
  return client;
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function pauseFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

async function within<T>(
  work: Promise<T>,
  ms: number,
  signal: AbortSignal,
  late = 'The app’s last pull request poll did not end in time.',
): Promise<T> {
  const limit = new AbortController();
  try {
    return await Promise.race([
      work,
      pauseFor(ms, AbortSignal.any([signal, limit.signal])).then(() => {
        throw signal.aborted ? new PollerSessionEndedError() : new Error(late);
      }),
    ]);
  } finally {
    limit.abort();
  }
}

function lostOwnership(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    error.payload.kind === 'unavailable' &&
    error.payload.retry.kind !== 'never'
  );
}

export function createPrPollerHandover(
  ports: PrPollerHandoverPorts,
): PrPollerHandover {
  let owner: PrPollerOwner = 'app';
  let running: AbortController | undefined;
  let session: Session | undefined;
  const waiting = new Set<() => void>();
  const refreshing = new Map<string, Promise<DaemonPrRefresh>>();
  let confirmed: Set<string> | undefined = new Set();
  let woken = false;
  let wake: (() => void) | undefined;

  function setOwner(next: PrPollerOwner): void {
    owner = next;
    if (next === 'changing') return;
    for (const resolve of [...waiting]) {
      waiting.delete(resolve);
      resolve();
    }
  }

  function notice(): void {
    woken = true;
    wake?.();
  }

  async function nextNotice(): Promise<void> {
    if (!woken)
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    wake = undefined;
    woken = false;
  }

  function openSession(
    client: DaemonClient,
    ended: AbortController,
    signal: AbortSignal,
  ): Session {
    let listed: string | undefined;
    let shown: string | undefined;
    let pushing: Promise<void> | undefined;
    let again = false;

    const limited = (ms: number): AbortSignal =>
      AbortSignal.any([signal, AbortSignal.timeout(ms)]);

    async function pushOnce(): Promise<void> {
      const tracked = ports.tracked();
      if (!tracked) throw new Error('The app has no worktree list yet.');
      if (tracked.key !== listed) {
        await client.instruction(SYNC_OP, tracked.params(), {
          signal: limited(PR_POLLER_HANDOVER_TIMINGS.callMs),
        });
        listed = tracked.key;
      }
      const target = ports.openWorktree();
      const open = JSON.stringify([target.projectId, target.worktreeId]);
      if (open === shown) return;
      try {
        const answer = await client.instruction(FOREGROUND_OP, target, {
          signal: limited(PR_POLLER_HANDOVER_TIMINGS.callMs),
        });
        shown = answer.tracked || target.projectId === null ? open : undefined;
      } catch (error) {
        shown = undefined;
        if (signal.aborted || lostOwnership(error)) throw error;
        logMainProcessWarn(
          '[github-poller] core-daemon did not take the open worktree',
          error,
        );
      }
    }

    const end = (error?: unknown): void => {
      if (ended.signal.aborted) return;
      if (error !== undefined && !signal.aborted)
        logMainProcessWarn(
          '[github-poller] the app polls pull requests again',
          error,
        );
      if (owner === 'daemon') setOwner('changing');
      ended.abort();
    };

    return {
      signal,
      client,
      push: () => {
        again = true;
        pushing ??= (async (): Promise<void> => {
          try {
            while (again) {
              again = false;
              await pushOnce();
            }
          } finally {
            pushing = undefined;
          }
        })();
        return pushing;
      },
      receive: (event) => {
        const handled = ports.receive(event);
        if (event.type !== 'pr_observed') return;
        const { projectId, worktreeId, currentSnapshot } = event;
        handled
          .then(() =>
            client.instruction(
              CONFIRM_OP,
              {
                projectId,
                worktreeId,
                repository: currentSnapshot.repository.fullName,
                number: currentSnapshot.pr.number,
                capturedAt: currentSnapshot.capturedAt,
              },
              { signal: limited(PR_POLLER_HANDOVER_TIMINGS.callMs) },
            ),
          )
          .catch(end);
      },
      end,
    };
  }

  async function handOver(
    client: DaemonClient,
    stopped: AbortSignal,
  ): Promise<boolean> {
    const ended = new AbortController();
    const signal = AbortSignal.any([stopped, client.signal, ended.signal]);
    const current = openSession(client, ended, signal);
    const opening = new AbortController();
    const openingTimer = setTimeout(
      () => opening.abort(),
      PR_POLLER_HANDOVER_TIMINGS.callMs,
    );
    openingTimer.unref?.();
    const stream = await client
      .openStream(
        EVENTS_OP,
        { revision: CORE_PULL_REQUEST_POLLER_OWNER_REVISION },
        {
          signal: AbortSignal.any([signal, opening.signal]),
          onFrame: (frame) => {
            if (frame.kind === 'end') current.end(frame.error ?? undefined);
            else current.receive(frame.item);
          },
        },
      )
      .finally(() => clearTimeout(openingTimer));

    setOwner('changing');
    let polledFor = 0;
    try {
      await within(
        ports.pause(),
        PR_POLLER_HANDOVER_TIMINGS.lastPollMs,
        signal,
      );
      await current.push();
      if (signal.aborted) throw new PollerSessionEndedError();
      session = current;
      setOwner('daemon');
      const startedAt = Date.now();
      ports.handedOver();
      current.push().catch((error: unknown) => current.end(error));
      await aborted(signal);
      polledFor = Date.now() - startedAt;
    } catch (error) {
      current.end(error);
    } finally {
      session = undefined;
      current.end();
      stream.close();
      confirmed = new Set();
      setOwner('app');
      ports.resume();
    }
    return polledFor >= PR_POLLER_HANDOVER_TIMINGS.steadyAfterMs;
  }

  async function run(stopped: AbortSignal): Promise<void> {
    const stopListening = onElectronDaemonLeaseActive(notice);
    let retryMs = PR_POLLER_HANDOVER_TIMINGS.firstRetryMs;
    let connectRetryMs = PR_POLLER_HANDOVER_TIMINGS.firstRetryMs;
    try {
      while (!stopped.aborted) {
        await nextNotice();
        if (stopped.aborted || !selectDaemonPrPoller() || !ports.tracked())
          continue;
        let client: DaemonClient | null = null;
        try {
          client = await connect(stopped);
          if (client && !offersPolling(client)) {
            connectRetryMs = PR_POLLER_HANDOVER_TIMINGS.firstRetryMs;
            await aborted(AbortSignal.any([stopped, client.signal]));
            woken = stopped.aborted;
            continue;
          }
          if (client && (await handOver(client, stopped)))
            retryMs = PR_POLLER_HANDOVER_TIMINGS.firstRetryMs;
        } catch (error) {
          if (client && !stopped.aborted)
            logMainProcessWarn(
              '[github-poller] core-daemon did not take over polling',
              error,
            );
        }
        if (!client) {
          await pauseFor(connectRetryMs, stopped);
          connectRetryMs = Math.min(
            connectRetryMs * 2,
            PR_POLLER_HANDOVER_TIMINGS.longestConnectRetryMs,
          );
          notice();
          continue;
        }
        connectRetryMs = PR_POLLER_HANDOVER_TIMINGS.firstRetryMs;
        await pauseFor(retryMs, stopped);
        retryMs = Math.min(
          retryMs * 2,
          PR_POLLER_HANDOVER_TIMINGS.longestRetryMs,
        );
        notice();
      }
    } finally {
      stopListening();
    }
  }

  async function refreshInDaemon(
    projectId: string,
    worktreeId: string,
  ): Promise<DaemonPrRefresh> {
    const current = session;
    if (!current) return { handled: false };
    try {
      await current.push();
    } catch (error) {
      current.end(error);
      return { handled: false };
    }
    try {
      const { status } = await current.client.instruction(
        REFRESH_OP,
        { projectId, worktreeId },
        {
          signal: AbortSignal.any([
            current.signal,
            AbortSignal.timeout(PR_POLLER_HANDOVER_TIMINGS.refreshMs),
          ]),
        },
      );
      return { handled: true, status };
    } catch (error) {
      if (!current.signal.aborted && !lostOwnership(error)) throw error;
      current.end(error);
      return { handled: false };
    }
  }

  async function lastSaveEnded(target: SavedPrState): Promise<void> {
    const asked = confirmed;
    const key = JSON.stringify([
      target.projectId,
      target.worktreeId,
      target.repoStorageKey,
    ]);
    if (!asked || asked.has(key) || !selectDaemonPrPoller()) return;
    const { callMs } = PR_POLLER_HANDOVER_TIMINGS;
    const limit = AbortSignal.timeout(callMs);
    try {
      await within(
        connect(limit).then((client) =>
          client?.instruction(SETTLE_OP, target, { signal: limit }),
        ),
        callMs,
        new AbortController().signal,
        'core-daemon did not confirm its last save in time.',
      );
      asked.add(key);
    } catch (error) {
      if (confirmed !== asked) return;
      confirmed = undefined;
      logMainProcessWarn(
        '[github-poller] the app polls without waiting for core-daemon',
        error,
      );
    }
  }

  return {
    owner: () => owner,
    lastSaveEnded,
    settled: () =>
      owner === 'changing'
        ? new Promise((resolve) => waiting.add(resolve))
        : Promise.resolve(),
    start: () => {
      if (running) return;
      running = new AbortController();
      woken = false;
      void run(running.signal);
    },
    stop: () => {
      if (!running) return;
      running.abort();
      running = undefined;
      notice();
    },
    changed: () => {
      if (session) {
        const current = session;
        current.push().catch((error: unknown) => current.end(error));
      } else notice();
    },
    refresh: async (projectId, worktreeId) => {
      const key = JSON.stringify([projectId, worktreeId]);
      const next = (): Promise<DaemonPrRefresh> =>
        refreshInDaemon(projectId, worktreeId);
      const run = refreshing.get(key)?.then(next, next) ?? next();
      refreshing.set(key, run);
      try {
        return await run;
      } finally {
        if (refreshing.get(key) === run) refreshing.delete(key);
      }
    },
  };
}
