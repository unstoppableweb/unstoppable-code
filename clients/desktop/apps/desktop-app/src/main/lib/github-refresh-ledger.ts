import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS,
  type CanopyCallerDescriptor,
  type CorePullRequestWatchLedgerEntry,
  type CorePullRequestWatchLedgerOutcome,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from './paths';

/*
 * The PR watcher's refresh ledger (`github_refresh_ledger`, CAN-9912) lives
 * on core-daemon, its only reader and writer. The poller reads and records
 * entries through `core.pullRequest.watchLedger.*` as the launching
 * desktop's proven peer; main never opens the file.
 *
 * Unavailable daemon: every call rejects and the poller already tolerates
 * that, so a worktree re-polls at its steady interval with no schedule
 * hint. There is no in-process fallback.
 */

export type GitHubRefreshLedgerEntry = CorePullRequestWatchLedgerEntry;

/** Every desktop platform routes; nothing here is POSIX-only. */
export const DAEMON_PR_WATCH_LEDGER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * The poller awaits a record before each GitHub read, so a stalled daemon
 * delays one poll by at most this, then the poll goes ahead without it.
 */
export const DAEMON_PR_WATCH_LEDGER_CALL_TIMEOUT_MS = 5_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonPrWatchLedger(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_PR_WATCH_LEDGER_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** One owner for every call, so calls share one session (see process PIDs). */
const owner = new AbortController();

function withinBound<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(new Error('core-daemon did not answer the ledger call in time.'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

type DaemonClient = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>['client'];

async function onDaemon<T>(
  run: (client: DaemonClient, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!selectDaemonPrWatchLedger())
    throw new Error('The PR watch ledger is not routed to core-daemon here.');
  const signal = AbortSignal.any([
    owner.signal,
    AbortSignal.timeout(DAEMON_PR_WATCH_LEDGER_CALL_TIMEOUT_MS),
  ]);
  return withinBound(
    (async () => {
      const context = await getElectronDaemonFilesContext();
      if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
        throw new Error('core-daemon serves another data root.');
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:pr-watch-ledger',
        authorityId: context.authorityId,
        interfaceKind: 'desktop',
        grants: [CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS.host],
      };
      const { client } = await getElectronDaemonConnections().get(
        caller,
        owner.signal,
      );
      return run(client, signal);
    })(),
    signal,
  );
}

function record(
  args: { projectId: string; worktreeId: string; createdAt?: string },
  outcome: CorePullRequestWatchLedgerOutcome,
): Promise<GitHubRefreshLedgerEntry> {
  return onDaemon(async (client, signal) => {
    const result = await client.instruction(
      'core.pullRequest.watchLedger.record',
      {
        projectId: args.projectId,
        worktreeId: args.worktreeId,
        ...(args.createdAt ? { createdAt: args.createdAt } : {}),
        outcome,
      },
      { signal },
    );
    return result.entry;
  });
}

export function readGitHubRefreshLedgerEntry(
  projectId: string,
  worktreeId: string,
  createdAt?: string,
): Promise<GitHubRefreshLedgerEntry | null> {
  return onDaemon(async (client, signal) => {
    const result = await client.query(
      'core.pullRequest.watchLedger.read',
      { projectId, worktreeId, ...(createdAt ? { createdAt } : {}) },
      { signal },
    );
    return result.entry;
  });
}

export async function recordGitHubRefreshAttempt(args: {
  projectId: string;
  worktreeId: string;
  createdAt?: string;
  attemptedAt: number;
}): Promise<void> {
  await record(args, { kind: 'attempt', at: args.attemptedAt });
}

export async function recordGitHubRefreshSuccess(args: {
  projectId: string;
  worktreeId: string;
  createdAt?: string;
  succeededAt: number;
  dataChanged: boolean;
  nextDueAt: number;
}): Promise<void> {
  await record(args, {
    kind: 'success',
    at: args.succeededAt,
    dataChanged: args.dataChanged,
    nextDueAt: args.nextDueAt,
  });
}

export function recordGitHubRefreshFailure(args: {
  projectId: string;
  worktreeId: string;
  createdAt?: string;
  failedAt: number;
}): Promise<GitHubRefreshLedgerEntry> {
  return record(args, { kind: 'failure', at: args.failedAt });
}

/** The daemon serializes it with records, so a neighbor's write is never lost. */
export async function removeGitHubRefreshLedgerEntry(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  await onDaemon((client, signal) =>
    client.instruction(
      'core.pullRequest.watchLedger.remove',
      { projectId, worktreeId },
      { signal },
    ),
  );
}
