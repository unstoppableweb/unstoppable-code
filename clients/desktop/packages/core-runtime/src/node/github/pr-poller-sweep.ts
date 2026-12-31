import type { GitHubBrokerError } from './broker/errors';
import type { DaemonGitHubBroker } from './daemon-github-broker';
import { worktreeKey } from './pr-poller-scheduler';
import {
  fetchPullRequestSweep,
  isBoundDispatchScope,
  isGitHubRateLimitError,
  type PrPollerSweepRead,
  type SweepRepoRead,
} from './pr-poller-sweep-read';
import {
  assertStands,
  latchedPrPollerGuard,
  type PrPollerGuard,
  type PrPollerGuardSignals,
} from './pr-poller-guard';
import type {
  PrReadIdentity,
  RecordedRefresh,
  SweptTarget,
} from './pr-poller-refresh';
import type { BranchPullRequestLookup } from './pr-sweep';
import type { RepoPrTrackingData } from './pr-tracking-model';
import type { GitHubRepositoryRef } from './request-handle';

export interface SweepTrackedEntry {
  projectId: string;
  worktreeId: string;
}

export type SweepReadIdentity = PrReadIdentity;

export interface SweepRunRecorder {
  beginPhase1(): void;
  recordPrepareWorktree(elapsedMs: number): void;
  endPhase1(): void;
  recordIdentity(elapsedMs: number): void;
  beginPhase2(): void;
  recordLookupSkippedNoToken(): void;
  recordLookup(
    elapsedMs: number,
    branches: number,
    outcome: 'ok' | 'failed',
  ): void;
  beginPhase3(): void;
  recordRefreshSkipped(): void;
  recordRefresh(elapsedMs: number, outcome: 'ok' | 'failed'): void;
  markStoppedForRateLimit(): void;
}

export type SweepRefreshRead<R> = R & {
  trackingData: RepoPrTrackingData | null;
  stands: PrPollerGuard;
  lapse: () => void;
};

type Ids = [projectId: string, worktreeId: string];

export interface PrPollerSweepPorts<
  E extends SweepTrackedEntry,
  I extends SweepReadIdentity,
  R extends SweepRepoRead & I,
  T,
  S,
> {
  readonly broker: Pick<DaemonGitHubBroker, 'dispatch' | 'current'>;
  readonly swept: PrPollerSweepRead<R>;
  sampleGuard(entry: E): PrPollerGuard;
  readonly guardSignals?: PrPollerGuardSignals;
  isStopped(): boolean;
  resolveRefreshTargets(...ids: Ids): Promise<T[]>;
  prepareRepoRefreshes(...args: [...Ids, targets: T[]]): Promise<R[]>;
  readScriptTimeoutMinutes(): Promise<number>;
  readIdentity(): Promise<I>;
  unavailableIdentity(): I;
  isIdentityCurrent(identity: I): boolean;
  recordedRefresh(
    ...args: [...Ids, refresh: RecordedRefresh<S>, isCurrent: () => boolean]
  ): Promise<S | null>;
  applyRepoRefreshes(
    ...args: [
      ...Ids,
      reads: SweepRefreshRead<R>[],
      scriptTimeoutMinutes: number,
      isCurrent: () => boolean,
    ]
  ): Promise<S | null>;
  applyEmptyRefresh(
    ...args: [...Ids, isCurrent: () => boolean]
  ): Promise<S | null>;
  commitSweptTargets(staged: Map<string, SweptTarget>): void;
  beginRun?(entries: number): SweepRunRecorder;
  finishRun?(run: SweepRunRecorder): void;
  now(): number;
}

export interface SweepWorktree<E, R> {
  entry: E;
  key: string;
  reads: R[] | null;
  guard: PrPollerGuard;
}

export interface PrPollerSweep<E extends SweepTrackedEntry> {
  sweep(entries: E[]): Promise<void>;
}

const NO_RECORDER: SweepRunRecorder = {
  beginPhase1: () => undefined,
  recordPrepareWorktree: () => undefined,
  endPhase1: () => undefined,
  recordIdentity: () => undefined,
  beginPhase2: () => undefined,
  recordLookupSkippedNoToken: () => undefined,
  recordLookup: () => undefined,
  beginPhase3: () => undefined,
  recordRefreshSkipped: () => undefined,
  recordRefresh: () => undefined,
  markStoppedForRateLimit: () => undefined,
};

export function remoteKey(remote: GitHubRepositoryRef): string {
  return `${remote.owner}/${remote.repo}`.toLowerCase();
}

function isKeyableId(id: string): boolean {
  return id !== '' && !id.includes('/') && !id.includes('\0');
}

export function createPrPollerSweep<
  E extends SweepTrackedEntry,
  I extends SweepReadIdentity,
  R extends SweepRepoRead & I,
  T,
  S,
>(ports: PrPollerSweepPorts<E, I, R, T, S>): PrPollerSweep<E> {
  async function prepareSweepWorktree(
    entry: E,
    guard: PrPollerGuard,
  ): Promise<SweepWorktree<E, R>> {
    const key = worktreeKey(entry.projectId, entry.worktreeId);
    if (!guard()) return { entry, key, reads: null, guard };
    try {
      const targets = await ports.resolveRefreshTargets(
        entry.projectId,
        entry.worktreeId,
      );
      const prepared = await ports.prepareRepoRefreshes(
        entry.projectId,
        entry.worktreeId,
        targets,
      );
      return { entry, key, reads: prepared, guard };
    } catch {
      return { entry, key, reads: null, guard };
    }
  }

  const isCurrent = (worktree: SweepWorktree<E, R>): boolean =>
    !ports.isStopped() && worktree.guard();

  async function refreshSweptWorktree(
    worktree: SweepWorktree<E, R>,
    lookups: Map<string, Map<string, BranchPullRequestLookup>>,
    scriptTimeoutMinutes: number,
    stillCurrent: PrPollerGuard,
    bindReadGuard: (readGuard: PrPollerGuard) => void,
    lapse: () => void,
  ): Promise<S | null> {
    const { entry, key, reads } = worktree;
    assertStands(stillCurrent);
    if (reads === null) {
      throw new Error('Could not resolve the worktree repositories.');
    }
    bindReadGuard(stillCurrent);
    if (reads.length === 0) {
      return ports.applyEmptyRefresh(
        entry.projectId,
        entry.worktreeId,
        stillCurrent,
      );
    }
    const staged = new Map<string, SweptTarget>();
    const completed: SweepRefreshRead<R>[] = [];
    const opened = ports.guardSignals?.open(stillCurrent);
    try {
      for (const read of reads) {
        const lookup = read.remote
          ? lookups.get(remoteKey(read.remote))?.get(read.branchName)
          : undefined;
        completed.push({
          ...read,
          stands: stillCurrent,
          lapse,
          trackingData: read.branchName
            ? await ports.swept.readSwept(
                key,
                read,
                lookup ?? { kind: 'unresolved' },
                staged,
                stillCurrent,
                opened?.signal,
                lapse,
              )
            : null,
        });
      }
    } finally {
      opened?.close();
    }
    assertStands(stillCurrent);
    const status = await ports.applyRepoRefreshes(
      entry.projectId,
      entry.worktreeId,
      completed,
      scriptTimeoutMinutes,
      stillCurrent,
    );
    if (stillCurrent()) ports.commitSweptTargets(staged);
    return status;
  }

  function stopForRateLimit(
    run: SweepRunRecorder,
    error: GitHubBrokerError,
  ): void {
    if (!ports.isStopped()) ports.swept.pauseSweep(error);
    run.markStoppedForRateLimit();
  }

  async function runSweep(entries: E[], run: SweepRunRecorder): Promise<void> {
    if (ports.isStopped()) return;
    const sampled = entries
      .filter(
        (entry) =>
          isKeyableId(entry.projectId) && isKeyableId(entry.worktreeId),
      )
      .map((entry) => ({ entry, guard: ports.sampleGuard(entry) }));
    const scriptTimeoutMinutes = await ports.readScriptTimeoutMinutes();
    run.beginPhase1();
    const worktrees: SweepWorktree<E, R>[] = [];
    for (const { entry, guard } of sampled) {
      if (ports.isStopped()) return;
      const prepareStartedAt = ports.now();
      worktrees.push(await prepareSweepWorktree(entry, guard));
      run.recordPrepareWorktree(ports.now() - prepareStartedAt);
    }
    run.endPhase1();
    if (ports.isStopped()) return;
    const needsIdentity = worktrees.some((worktree) =>
      worktree.reads?.some((read) => read.remote !== null),
    );
    const identityStartedAt = ports.now();
    const identity = needsIdentity
      ? await ports.readIdentity()
      : ports.unavailableIdentity();
    if (needsIdentity) run.recordIdentity(ports.now() - identityStartedAt);
    for (const worktree of worktrees) {
      worktree.reads =
        worktree.reads?.map((read) => ({ ...read, ...identity })) ?? null;
    }
    if (ports.isStopped()) return;

    run.beginPhase2();
    const branchesByRemote = new Map<
      string,
      {
        remote: GitHubRepositoryRef;
        branches: string[];
        askedBy: Map<string, SweepWorktree<E, R>[]>;
      }
    >();
    for (const worktree of worktrees) {
      for (const read of worktree.reads ?? []) {
        if (!read.remote) continue;
        const group = branchesByRemote.get(remoteKey(read.remote)) ?? {
          remote: read.remote,
          branches: [],
          askedBy: new Map<string, SweepWorktree<E, R>[]>(),
        };
        group.branches.push(read.branchName);
        group.askedBy.set(read.branchName, [
          ...(group.askedBy.get(read.branchName) ?? []),
          worktree,
        ]);
        branchesByRemote.set(remoteKey(read.remote), group);
      }
    }
    const sampledIdentityCurrent = latchedPrPollerGuard(
      () => !needsIdentity || ports.isIdentityCurrent(identity),
    );

    const lookups = new Map<string, Map<string, BranchPullRequestLookup>>();
    for (const [groupKey, group] of Array.from(branchesByRemote.entries())) {
      if (ports.isStopped()) return;
      if (
        !isBoundDispatchScope(identity.dispatchScope) ||
        !identity.authenticationScope
      ) {
        run.recordLookupSkippedNoToken();
        continue;
      }
      const lookupStartedAt = ports.now();
      const signals = ports.guardSignals;
      const branchStands = (branch: string): boolean =>
        !ports.isStopped() &&
        sampledIdentityCurrent() &&
        (group.askedBy.get(branch) ?? []).some(isCurrent);
      try {
        lookups.set(
          groupKey,
          await fetchPullRequestSweep(
            ports.broker,
            group.remote,
            group.branches,
            {
              dispatchScope: identity.dispatchScope,
              branchStands,
              ...(signals && {
                openSignal: (
                  stands: () => boolean,
                ): ReturnType<PrPollerGuardSignals['open']> =>
                  signals.open(stands),
              }),
            },
          ),
        );
        run.recordLookup(
          ports.now() - lookupStartedAt,
          group.branches.length,
          'ok',
        );
      } catch (error) {
        run.recordLookup(
          ports.now() - lookupStartedAt,
          group.branches.length,
          'failed',
        );
        if (isGitHubRateLimitError(error)) {
          if (sampledIdentityCurrent()) stopForRateLimit(run, error);
          return;
        }
        lookups.set(groupKey, new Map());
      }
    }
    if (ports.isStopped()) return;

    run.beginPhase3();
    for (const worktree of worktrees) {
      if (ports.isStopped()) return;
      const { entry } = worktree;
      if (!isCurrent(worktree) || !sampledIdentityCurrent()) {
        run.recordRefreshSkipped();
        continue;
      }
      const refreshStartedAt = ports.now();
      let readLapsed = false;
      const stillCurrent = latchedPrPollerGuard(
        () => !readLapsed && isCurrent(worktree) && sampledIdentityCurrent(),
      );
      const lapse = (): void => {
        readLapsed = true;
        stillCurrent();
      };
      let rateLimit: GitHubBrokerError | null = null;
      try {
        await ports.recordedRefresh(
          entry.projectId,
          entry.worktreeId,
          async (bindReadGuard) => {
            try {
              return await refreshSweptWorktree(
                worktree,
                lookups,
                scriptTimeoutMinutes,
                stillCurrent,
                bindReadGuard,
                lapse,
              );
            } catch (error) {
              if (isGitHubRateLimitError(error)) rateLimit = error;
              throw error;
            }
          },
          stillCurrent,
        );
        run.recordRefresh(
          ports.now() - refreshStartedAt,
          rateLimit ? 'failed' : 'ok',
        );
      } catch (error) {
        run.recordRefresh(ports.now() - refreshStartedAt, 'failed');
        if (isGitHubRateLimitError(error)) rateLimit = error;
      }
      if (rateLimit) {
        if (!readLapsed && sampledIdentityCurrent())
          stopForRateLimit(run, rateLimit);
        return;
      }
    }
  }

  async function sweep(entries: E[]): Promise<void> {
    const run = ports.beginRun?.(entries.length) ?? NO_RECORDER;
    try {
      await runSweep(entries, run);
    } finally {
      ports.finishRun?.(run);
    }
  }

  return { sweep };
}
