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
// - M2: each worktree's guard (the poller's one guard, sampled before its
//   first await: same tracked entry, same `createdAt`, no removal pending,
//   poller running) is rechecked before every phase-3 refresh, inside it
//   before each read, before each `pr_swept`, before the apply, and again
//   before `commitSweptTargets`.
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
  /**
   * The worktree's latched guard the sweep read under; the advance reuses
   * it as the read's guard (`RepoRefreshRead.stands`).
   */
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
  /**
   * The poller's guard for this entry, sampled now (M2): the composition's
   * one guard source, so a sweep and an interactive refresh agree.
   */
  sampleGuard(entry: E): PrPollerGuard;
  /** Aborts a read's GitHub requests in flight once its guard falls. */
  readonly guardSignals?: PrPollerGuardSignals;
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
    ...args: [...Ids, refresh: RecordedRefresh<S>, isCurrent: () => boolean]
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
  /** Sampled before the worktree's first await. */
  guard: PrPollerGuard;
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
    guard: PrPollerGuard,
  ): Promise<SweepWorktree<E, R>> {
    const key = worktreeKey(entry.projectId, entry.worktreeId);
    // Checked once at sampling, before any await: a worktree whose removal is
    // already pending is never prepared, and its guard stays fallen even if
    // that removal rolls back while other worktrees are prepared.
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
    /**
     * The worktree's one latched guard (worktree and sampled identity): the
     * recorder's preflight, every read, the apply, each read's guard in the
     * advance, the swept-target commit and the recorder's outcome share it,
     * so once any of them sees it fall, none of them stands again.
     */
    stillCurrent: PrPollerGuard,
    bindReadGuard: (readGuard: PrPollerGuard) => void,
    /** Fails `stillCurrent` when a read's own identity check fails. */
    lapse: () => void,
  ): Promise<S | null> {
    const { entry, key, reads } = worktree;
    assertStands(stillCurrent);
    if (reads === null) {
      throw new Error('Could not resolve the worktree repositories.');
    }
    // The recorder answers, and records, nothing for a switched account.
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
          // The advance reuses this guard for the read instead of building
          // its own identity latch.
          stands: stillCurrent,
          lapse,
          trackingData: read.branchName
            ? await ports.swept.readSwept(
                key,
                read,
                lookup ?? { kind: 'unresolved' },
                staged,
                // Worktree and identity, before the read and before its event.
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
    // The same latched guard: an identity the advance saw fall fails the
    // commit and the recorder's outcome even if it has come back since.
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
    // Claim every entry together. A refresh started while preparing another
    // worktree must supersede this sweep, including for its last worktree.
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
        /** The worktrees asking for each branch. */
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
    // A branch is looked up only while a worktree asking for it still
    // stands under the sampled identity (checked before every chunk).
    const sampledIdentityCurrent = latchedPrPollerGuard(
      () => !needsIdentity || ports.isIdentityCurrent(identity),
    );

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
      // No ledger attempt for a replaced worktree or a switched account.
      if (!isCurrent(worktree) || !sampledIdentityCurrent()) {
        run.recordRefreshSkipped();
        continue;
      }
      const refreshStartedAt = ports.now();
      // One latch per worktree, from the recorder's preflight to its outcome.
      // A read's own identity check that fails also fails it (`lapse`).
      let readLapsed = false;
      const stillCurrent = latchedPrPollerGuard(
        () => !readLapsed && isCurrent(worktree) && sampledIdentityCurrent(),
      );
      const lapse = (): void => {
        readLapsed = true;
        stillCurrent();
      };
      // S3d's recorder answers null for a worktree superseded mid-read, which
      // would swallow a rate limit the read hit; keep it to pause anyway.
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
          // Worktree and the sampled identity, from the recorder's preflight.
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
