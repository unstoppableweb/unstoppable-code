// CAN-9912 S3d: the PR poller's interactive refresh path, ported from desktop
// main/lib/github-poller.ts (prepareRepoRefreshes, the swept-target cache,
// readInteractively, refreshNowCore, recordedRefresh, refreshNow). Inert until
// S3f composes it: the host injects its W5 and Git readers, the scheduler's
// tracked entries and the step that advances and publishes PR state.
import { isGitHubBrokerError } from './broker/errors';
import type { RepoPrTrackingData } from './pr-tracking-model';
import type {
  PrRateLimitNotice,
  PrTrackingDispatchScope,
  PrTrackingReadOptions,
  PrTrackingReader,
} from './pr-tracking-snapshot';
import type { RefreshLedgerStore } from './refresh-ledger-store';
import type { GitHubRepositoryRef } from './request-handle';
import type { HookOverrides } from '../workspace/workspace-config-types';

export const COMMENT_COLLECTION_HOOK_TRIGGERS: ReadonlySet<string> = new Set([
  'pr:update:comments',
  'pr:reviews:new',
  'pr:reviews:new:has-comments',
]);

export interface RepoRefreshTarget {
  target: 'project' | 'workspace-root' | 'workspace-repo';
  repoId?: string;
  repoName: string;
  repoPath: string;
  repoStorageKey: string;
}

/**
 * Desktop's `SnapshotReadIdentity`. `dispatchScope` stands for its credential
 * lease: the scope the read dispatches under, unset when there is none.
 * `authenticationScope` must name that same credential (PAT or gh account):
 * the swept cache matches on it. A host extends it with what its apply step
 * rechecks (credential generations).
 */
export interface PrReadIdentity {
  dispatchScope: PrTrackingDispatchScope | undefined;
  authenticationScope: string | undefined;
  credentialScope: string | undefined;
}

export type PreparedRepoRefresh<I extends PrReadIdentity = PrReadIdentity> =
  I & {
    remote: GitHubRepositoryRef | null;
    target: RepoRefreshTarget;
    branchName: string;
    /** Resolved hook actions by trigger; an array marks a configured one. */
    hookActionsByTrigger: HookOverrides | null;
    includeCommentCollections: boolean;
  };

export type RepoRefreshRead<I extends PrReadIdentity = PrReadIdentity> =
  PreparedRepoRefresh<I> & { trackingData: RepoPrTrackingData | null };

/** A sweep's view of one read; `pullRequest` is its `SweptPullRequest`. */
export interface SweepReadMark {
  pullRequest: {
    number: number;
    checksInFlight: boolean;
    fingerprint: { status: string; remarks: string };
  } | null;
  fullRead: boolean;
  now: number;
}

/** The last read of one repository of one worktree, for the next sweep. */
export interface SweptTarget {
  authenticationScope: string | undefined;
  credentialScope: string | undefined;
  branchName: string;
  trackingData: RepoPrTrackingData;
  pullRequestNumber: number | null;
  fingerprint: { status: string; remarks: string } | null;
  checksInFlight: boolean;
  lastFullReadAt: number;
  includesComments: boolean;
}

/** The tracked entry fields this path reads and advances (the scheduler's). */
export interface RefreshTrackedEntry<S> {
  createdAt?: string;
  lastStatus: S | null;
  lastCheckedAt: number;
  steadyDueAt: number;
  steadyHydrationGeneration: number;
  steadyHydrationPending: boolean;
}

type Ids = [projectId: string, worktreeId: string];

export interface PrPollerRefreshPorts<S, I extends PrReadIdentity> {
  readonly reader: Pick<PrTrackingReader, 'fetchRepoPrTrackingDataForRemote'>;
  readonly ledger: Pick<RefreshLedgerStore, 'record'>;
  /** The tracked, non-retiring entry (desktop `ensureTracked` with no row:
   * never creates one; reconciliation owns membership). */
  ensureTracked(...ids: Ids): RefreshTrackedEntry<S> | undefined;
  /** The tracked entry now, never created. */
  trackedEntry(...ids: Ids): RefreshTrackedEntry<S> | undefined;
  stopTracking(...ids: Ids): void;
  isRemovalPending(...ids: Ids): boolean;
  isReadAvailable(...ids: Ids): Promise<boolean>;
  withGitRead<T>(
    ...args: [...Ids, unavailable: T, read: () => Promise<T>]
  ): Promise<T>;
  resolveTargets(...ids: Ids): Promise<RepoRefreshTarget[]>;
  currentBranch(repoPath: string): Promise<string>;
  resolveRemote(repoPath: string): Promise<GitHubRepositoryRef | null>;
  hookActions(
    ...args: [...Ids, target: RepoRefreshTarget]
  ): Promise<HookOverrides>;
  unavailableIdentity(): I;
  readIdentity(): Promise<I>;
  scriptTimeoutMinutes(): Promise<number>;
  applyEmpty(...ids: Ids): Promise<S | null>;
  /**
   * Advances snapshots and publishes status once every read completed. As on
   * desktop, a skip (the worktree became unreadable) still returns, and the
   * reads it was given are cached: they were read under the sampled identity.
   */
  apply(
    ...args: [...Ids, reads: RepoRefreshRead<I>[], scriptTimeoutMinutes: number]
  ): Promise<S | null>;
  steadyRefreshInterval(status: S | null): number;
  equivalentStatuses(previous: S | null, next: S | null): boolean;
  emitRateLimit(event: PrRateLimitNotice & { message: string }): void;
  now(): number;
}

export const worktreeKey = (projectId: string, worktreeId: string): string =>
  `${projectId}/${worktreeId}`;

export const sweptTargetKey = (key: string, repoStorageKey: string): string =>
  `${key}\0${repoStorageKey}`;

type Staged = Map<string, SweptTarget>;
type SkipNotice = NonNullable<PrTrackingReadOptions['onCommentFetchSkipped']>;

export interface PrPollerRefresh<S, I extends PrReadIdentity> {
  notifyCommentFetchSkipped: SkipNotice;
  prepareRepoRefreshes(
    ...args: [...Ids, targets: RepoRefreshTarget[]]
  ): Promise<PreparedRepoRefresh<I>[]>;
  rememberRead(
    key: string,
    read: PreparedRepoRefresh<I>,
    trackingData: RepoPrTrackingData,
    sweep: SweepReadMark,
    staged: Staged,
  ): void;
  commitSweptTargets(staged: Staged): void;
  /** Drops a removed worktree's sweep state (desktop `removeTrackedKey`). */
  forgetSweptTargets(key: string): void;
  readonly sweptTargets: ReadonlyMap<string, SweptTarget>;
  recordedRefresh(
    ...args: [...Ids, refresh: () => Promise<S | null>]
  ): Promise<S | null>;
  /** An interactive read of one worktree: focus, Merge, explicit refreshes. */
  refreshNow(...ids: Ids): Promise<S | null>;
}

export function createPrPollerRefresh<S, I extends PrReadIdentity>(
  ports: PrPollerRefreshPorts<S, I>,
): PrPollerRefresh<S, I> {
  const sweptTargets = new Map<string, SweptTarget>();
  let lastCommentFetchSkipNoticeAt = 0;

  const notifyCommentFetchSkipped: SkipNotice = (message, rateLimit) => {
    if (!rateLimit) return;
    const now = ports.now();
    if (now - lastCommentFetchSkipNoticeAt < 60_000) return;
    lastCommentFetchSkipNoticeAt = now;
    ports.emitRateLimit({ message, ...rateLimit });
  };

  async function prepareRepoRefreshes(
    projectId: string,
    worktreeId: string,
    targets: RepoRefreshTarget[],
  ): Promise<PreparedRepoRefresh<I>[]> {
    return ports.withGitRead<PreparedRepoRefresh<I>[]>(
      projectId,
      worktreeId,
      [],
      async () => {
        const prepared: PreparedRepoRefresh<I>[] = [];
        for (const target of targets) {
          const branchName = await ports
            .currentBranch(target.repoPath)
            .catch(() => '');
          if (!branchName) {
            prepared.push({
              ...ports.unavailableIdentity(),
              remote: null,
              target,
              branchName,
              hookActionsByTrigger: null,
              includeCommentCollections: false,
            });
            continue;
          }

          const hookActionsByTrigger = await ports
            .hookActions(projectId, worktreeId, target)
            .catch(() => null);
          // App Advisor's comment watcher probe (desktop
          // hasActiveCommentCollectionHookWatcher) arrives in S4; until then
          // there is no watcher, so only hooks ask for comment collections.
          const includeCommentCollections =
            hookActionsByTrigger !== null &&
            Array.from(COMMENT_COLLECTION_HOOK_TRIGGERS).some((triggerName) =>
              Array.isArray(hookActionsByTrigger[triggerName]),
            );
          // Read before the remote lookup's await, as the object literal did.
          const identity = ports.unavailableIdentity();
          const remote = await ports.resolveRemote(target.repoPath);
          prepared.push({
            ...identity,
            remote,
            target,
            branchName,
            hookActionsByTrigger,
            includeCommentCollections,
          });
        }
        return prepared;
      },
    );
  }

  function rememberRead(
    key: string,
    read: PreparedRepoRefresh<I>,
    trackingData: RepoPrTrackingData,
    sweep: SweepReadMark,
    staged: Staged,
  ): void {
    const stateKey = sweptTargetKey(key, read.target.repoStorageKey);
    const previous = sweptTargets.get(stateKey);
    const pullRequestNumber =
      sweep.pullRequest?.number ?? trackingData.status?.prNumber ?? null;
    const samePullRequest =
      previous !== undefined &&
      previous.authenticationScope === read.authenticationScope &&
      previous.credentialScope === read.credentialScope &&
      previous.branchName === read.branchName &&
      previous.pullRequestNumber === pullRequestNumber;
    staged.set(stateKey, {
      authenticationScope: read.authenticationScope,
      credentialScope: read.credentialScope,
      branchName: read.branchName,
      trackingData: trackingData.snapshot
        ? {
            ...trackingData,
            snapshot: {
              ...trackingData.snapshot,
              credentialScope: read.credentialScope,
            },
          }
        : trackingData,
      pullRequestNumber,
      fingerprint: sweep.pullRequest?.fingerprint ?? null,
      checksInFlight: sweep.pullRequest?.checksInFlight ?? false,
      lastFullReadAt:
        sweep.fullRead || !samePullRequest
          ? sweep.now
          : previous.lastFullReadAt,
      includesComments:
        // desktop hasCompleteCommentBaseline
        (trackingData.snapshot?.includesComments === true &&
          trackingData.snapshot.includesReviews &&
          trackingData.snapshot.includesReviewComments) ||
        (samePullRequest && previous.includesComments),
    });
  }

  /**
   * Sweep state is kept only once every repository of a worktree was read and
   * its snapshot advanced, so a partial failure re-reads all of them next time.
   */
  function commitSweptTargets(staged: Staged): void {
    for (const [stateKey, target] of Array.from(staged.entries())) {
      sweptTargets.set(stateKey, target);
    }
  }

  async function readInteractively(
    key: string,
    read: PreparedRepoRefresh<I>,
    staged: Staged,
  ): Promise<RepoPrTrackingData> {
    if (!read.remote) {
      return {
        status: null,
        snapshot: null,
        branchName: read.branchName,
        remote: null,
      };
    }
    // Unknown scopes would let the swept cache mix credentials: fail closed.
    if (!read.dispatchScope || !read.authenticationScope) {
      throw new Error('GitHub credential unavailable.');
    }
    const trackingData = await ports.reader.fetchRepoPrTrackingDataForRemote(
      read.remote,
      read.branchName,
      {
        includeCommentCollections: read.includeCommentCollections,
        onCommentFetchSkipped: notifyCommentFetchSkipped,
        priority: 'high',
        caller: 'pr-poller',
        dispatchScope: read.dispatchScope,
      },
    );
    rememberRead(
      key,
      read,
      trackingData,
      { pullRequest: null, fullRead: true, now: ports.now() },
      staged,
    );
    return trackingData;
  }

  async function refreshNowCore(
    projectId: string,
    worktreeId: string,
  ): Promise<S | null> {
    const scriptTimeoutMinutes = await ports.scriptTimeoutMinutes();
    const targets = await ports.resolveTargets(projectId, worktreeId);
    if (targets.length === 0) {
      return ports.applyEmpty(projectId, worktreeId);
    }
    const key = worktreeKey(projectId, worktreeId);
    let prepared = await prepareRepoRefreshes(projectId, worktreeId, targets);
    if (prepared.some((read) => read.remote !== null)) {
      const identity = await ports.readIdentity();
      prepared = prepared.map((read) => ({ ...read, ...identity }));
    }
    const staged: Staged = new Map();
    const reads: RepoRefreshRead<I>[] = [];
    for (const read of prepared) {
      reads.push({
        ...read,
        trackingData: read.branchName
          ? await readInteractively(key, read, staged)
          : null,
      });
    }
    const status = await ports.apply(
      projectId,
      worktreeId,
      reads,
      scriptTimeoutMinutes,
    );
    commitSweptTargets(staged);
    return status;
  }

  async function recordedRefresh(
    projectId: string,
    worktreeId: string,
    refresh: () => Promise<S | null>,
  ): Promise<S | null> {
    const entry = ports.ensureTracked(projectId, worktreeId);
    if (!entry) return null;
    if (!(await ports.isReadAvailable(projectId, worktreeId))) {
      // Missing folders, pending setup and unreadable lists skip this observation.
      // Keep membership so a later authoritative removal still runs cleanup.
      if (ports.isRemovalPending(projectId, worktreeId))
        ports.stopTracking(projectId, worktreeId);
      return null;
    }
    const ledgerTarget = { projectId, worktreeId, createdAt: entry.createdAt };
    const superseded = (): boolean =>
      ports.trackedEntry(projectId, worktreeId) !== entry ||
      ports.isRemovalPending(projectId, worktreeId);
    const previousStatus = entry.lastStatus;
    const attemptedAt = ports.now();
    await ports.ledger
      .record(ledgerTarget, { kind: 'attempt', at: attemptedAt })
      .catch(() => undefined);

    try {
      const status = await refresh();
      if (superseded()) return null;
      const succeededAt = ports.now();
      const nextDueAt = succeededAt + ports.steadyRefreshInterval(status);
      await ports.ledger
        .record(ledgerTarget, {
          kind: 'success',
          at: succeededAt,
          dataChanged: !ports.equivalentStatuses(previousStatus, status),
          nextDueAt,
        })
        .catch(() => undefined);
      entry.steadyHydrationGeneration += 1;
      entry.steadyHydrationPending = false;
      entry.lastCheckedAt = succeededAt;
      entry.steadyDueAt = nextDueAt;
      return status;
    } catch (error) {
      if (superseded()) return null;
      const failedAt = ports.now();
      const failureEntry = await ports.ledger
        .record(ledgerTarget, { kind: 'failure', at: failedAt })
        .catch(() => null);
      const retryAfterAt = Date.parse(failureEntry?.retryAfterAt ?? '');
      entry.steadyHydrationGeneration += 1;
      entry.steadyHydrationPending = false;
      entry.steadyDueAt =
        isGitHubBrokerError(error) &&
        error.code === 'rate_limited' &&
        error.retryAt !== undefined
          ? error.retryAt
          : Number.isFinite(retryAfterAt)
            ? retryAfterAt
            : failedAt + ports.steadyRefreshInterval(entry.lastStatus);
      throw error;
    }
  }

  return {
    notifyCommentFetchSkipped,
    prepareRepoRefreshes,
    rememberRead,
    commitSweptTargets,
    forgetSweptTargets: (key) => {
      for (const stateKey of Array.from(sweptTargets.keys()))
        if (stateKey.startsWith(`${key}\0`)) sweptTargets.delete(stateKey);
    },
    sweptTargets,
    recordedRefresh,
    refreshNow: (projectId: string, worktreeId: string): Promise<S | null> =>
      recordedRefresh(projectId, worktreeId, () =>
        refreshNowCore(projectId, worktreeId),
      ),
  };
}
