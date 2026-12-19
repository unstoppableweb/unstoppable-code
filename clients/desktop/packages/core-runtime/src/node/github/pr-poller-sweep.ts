// CAN-9912 L6 ghpoller S3e: the PR poller's batch sweep, ported from desktop
// main/lib/github-poller.ts (prepareSweepWorktree, remoteKey,
// refreshSweptWorktree, sweep, runSweep). Inert until S4: target resolution,
// refresh preparation and apply, the swept-target commit, read identity, the
// scheduler's tracked map and stop state, and the run recorder are injected
// ports, which S3f wires.
//
// Port contract (reviewer-l6 M1-M3):
// - M1: `isStopped()` is checked between phases, before every refresh, inside
//   it before the reads and the apply, and before the commit; once the poller
//   stops, the sweep pauses nothing, applies nothing and commits no swept
//   target. (S3d's recorder may still close a ledger attempt it opened.)
// - M2: `trackedEntry(key) === entry` is rechecked before every phase-3
//   refresh, inside it before the reads and the apply, and again before
//   `commitSweptTargets`.
// - M3: the sweep never prunes or writes the scheduler's tracked entries.
//   (S3d's `recordedRefresh` keeps desktop's cleanup of a worktree whose
//   removal is already pending; that is the recorder's, not the sweep's.)
//
// The read identity is sampled once per sweep, bound to one credential (else
// nothing is swept), and rechecked synchronously before every apply and
// commit, besides the per-read checks in `readSwept`.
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
import type { PrReadIdentity, SweptTarget } from './pr-poller-refresh';
import type { BranchPullRequestLookup } from './pr-sweep';
import type { RepoPrTrackingData } from './pr-tracking-model';
import type { GitHubRepositoryRef } from './request-handle';

/** The tracked entry fields the sweep reads (the scheduler's entry). */
export interface SweepTrackedEntry {
  projectId: string;
  worktreeId: string;
}

/** The read identity a sweep samples once and lays over every read. */
export type SweepReadIdentity = PrReadIdentity;

/** Desktop's `GitHubSweepRun`, less the step and ledger-write recorders. */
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
  /** The scheduler's tracked entry for `key`, never created (M2). */
  trackedEntry(key: string): E | undefined;
  /** True once the poller stopped (M1). */
  isStopped(): boolean;
  resolveRefreshTargets(...ids: Ids): Promise<T[]>;
  /** S3d `prepareRepoRefreshes`, under the unavailable identity. */
  prepareRepoRefreshes(...args: [...Ids, targets: T[]]): Promise<R[]>;
  readScriptTimeoutMinutes(): Promise<number>;
  /** One sample of the current credential for the whole sweep. */
  readIdentity(): Promise<I>;
  unavailableIdentity(): I;
  /** Synchronously: the broker and Cloud account generations of `identity`
   * are still current (as `readSwept`'s port). */
  isIdentityCurrent(identity: I): boolean;
  /**
   * S3d `recordedRefresh`: records the ledger attempt and outcome around
   * `refresh`, and answers null without a write for a superseded entry. The
   * host checks `isCurrent` after its availability check and before it opens
   * the ledger attempt, and answers null without any write when it is false
   * (the poller stopped or the entry was replaced: M1/M2); an attempt already
   * opened may still close. Its one membership change is desktop's: an entry
   * found unreadable while its removal is already pending is untracked, the
   * same untrack the pending removal performs (idempotent). It never prunes a
   * live entry, and the sweep adds no other path to `tracked` (M3).
   */
  recordedRefresh(
    ...args: [
      ...Ids,
      refresh: () => Promise<S | null>,
      isCurrent: () => boolean,
    ]
  ): Promise<S | null>;
  /**
   * Advances and publishes the worktree's PR state. `isCurrent` is false once
   * the poller stopped, the entry was replaced or removed, or the identity
   * changed: the host checks it at every write and publication point (M1/M2).
   */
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
  /** Starts one sweep run's recorder (desktop `beginGitHubSweep`). */
  beginRun?(entries: number): SweepRunRecorder;
  /** Ends a run: desktop's `finishGitHubSweepLogLine` and its log line. */
  finishRun?(run: SweepRunRecorder): void;
  now(): number;
}

export interface SweepWorktree<E, R> {
  entry: E;
  key: string;
  reads: R[] | null;
}

export interface PrPollerSweep<E extends SweepTrackedEntry> {
  /**
   * Read every due worktree with one fingerprint document per repository,
   * then read in detail only the pull requests whose fingerprint moved.
   */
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

/** Ids `worktreeKey` joins with "/" and the swept cache keys with a NUL. */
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
  ): Promise<SweepWorktree<E, R> | null> {
    // M2: two id pairs must never share one key (and so one swept target).
    if (!isKeyableId(entry.projectId) || !isKeyableId(entry.worktreeId)) {
      return null;
    }
    const key = worktreeKey(entry.projectId, entry.worktreeId);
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
      return { entry, key, reads: prepared };
    } catch {
      return { entry, key, reads: null };
    }
  }

  const isCurrent = (worktree: SweepWorktree<E, R>): boolean =>
    !ports.isStopped() && ports.trackedEntry(worktree.key) === worktree.entry;

  /** M1/M2: throws (so S3d's recorder writes nothing) once superseded. */
  function assertCurrent(worktree: SweepWorktree<E, R>): void {
    if (!isCurrent(worktree)) throw new Error('The swept worktree changed.');
  }

  async function refreshSweptWorktree(
    worktree: SweepWorktree<E, R>,
    lookups: Map<string, Map<string, BranchPullRequestLookup>>,
    scriptTimeoutMinutes: number,
    identity: I,
  ): Promise<S | null> {
    const { entry, key, reads } = worktree;
    assertCurrent(worktree);
    if (reads === null) {
      throw new Error('Could not resolve the worktree repositories.');
    }
    if (reads.length === 0) {
      return ports.applyEmptyRefresh(entry.projectId, entry.worktreeId, () =>
        isCurrent(worktree),
      );
    }
    const staged = new Map<string, SweptTarget>();
    const completed: SweepRefreshRead<R>[] = [];
    for (const read of reads) {
      const lookup = read.remote
        ? lookups.get(remoteKey(read.remote))?.get(read.branchName)
        : undefined;
      completed.push({
        ...read,
        trackingData: read.branchName
          ? await ports.swept.readSwept(
              key,
              read,
              lookup ?? { kind: 'unresolved' },
              staged,
            )
          : null,
      });
    }
    const identityCurrent = (): boolean =>
      reads.every((read) => !read.remote) || ports.isIdentityCurrent(identity);
    const stillCurrent = (): boolean =>
      isCurrent(worktree) && identityCurrent();
    assertCurrent(worktree);
    if (!identityCurrent()) {
      throw new Error('GitHub acquisition identity changed.');
    }
    const status = await ports.applyRepoRefreshes(
      entry.projectId,
      entry.worktreeId,
      completed,
      scriptTimeoutMinutes,
      stillCurrent,
    );
    // M1/M2: a worktree removed (or the poller stopped) during the read keeps
    // no swept targets; the next track starts from a full read.
    if (stillCurrent()) ports.commitSweptTargets(staged);
    return status;
  }

  /** M1: a rate limit seen after stop pauses nothing. */
  function stopForRateLimit(
    run: SweepRunRecorder,
    error: GitHubBrokerError,
  ): void {
    if (!ports.isStopped()) ports.swept.pauseSweep(error);
    run.markStoppedForRateLimit();
  }

  // The scheduler stamps `lastSweepAt` before it calls the sweep, as desktop
  // `runSweep` did before its first await.
  async function runSweep(entries: E[], run: SweepRunRecorder): Promise<void> {
    const scriptTimeoutMinutes = await ports.readScriptTimeoutMinutes();
    run.beginPhase1();
    const worktrees: SweepWorktree<E, R>[] = [];
    for (const entry of entries) {
      if (ports.isStopped()) return;
      const prepareStartedAt = ports.now();
      const worktree = await prepareSweepWorktree(entry);
      if (worktree) worktrees.push(worktree);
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
      { remote: GitHubRepositoryRef; branches: string[] }
    >();
    for (const worktree of worktrees) {
      for (const read of worktree.reads ?? []) {
        if (!read.remote) continue;
        const group = branchesByRemote.get(remoteKey(read.remote)) ?? {
          remote: read.remote,
          branches: [],
        };
        group.branches.push(read.branchName);
        branchesByRemote.set(remoteKey(read.remote), group);
      }
    }

    const lookups = new Map<string, Map<string, BranchPullRequestLookup>>();
    for (const [groupKey, group] of Array.from(branchesByRemote.entries())) {
      if (ports.isStopped()) return;
      // As readSwept: never sweep under an unknown credential.
      if (
        !isBoundDispatchScope(identity.dispatchScope) ||
        !identity.authenticationScope
      ) {
        run.recordLookupSkippedNoToken();
        continue;
      }
      const lookupStartedAt = ports.now();
      try {
        lookups.set(
          groupKey,
          await fetchPullRequestSweep(
            ports.broker,
            group.remote,
            group.branches,
            { dispatchScope: identity.dispatchScope },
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
          stopForRateLimit(run, error);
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
      if (!isCurrent(worktree)) {
        run.recordRefreshSkipped();
        continue;
      }
      const refreshStartedAt = ports.now();
      // S3d's recorder answers null for a worktree superseded mid-read, which
      // would swallow a rate limit the read hit; keep it to pause anyway.
      let rateLimit: GitHubBrokerError | null = null;
      try {
        await ports.recordedRefresh(
          entry.projectId,
          entry.worktreeId,
          async () => {
            try {
              return await refreshSweptWorktree(
                worktree,
                lookups,
                scriptTimeoutMinutes,
                identity,
              );
            } catch (error) {
              if (isGitHubRateLimitError(error)) rateLimit = error;
              throw error;
            }
          },
          () => isCurrent(worktree),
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
