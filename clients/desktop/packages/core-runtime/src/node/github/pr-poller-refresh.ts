import { redactRemoteUrlCredentialsInText } from '../clone-jobs/registry';
import { isGitHubBrokerError } from './broker/errors';
import {
  assertStands,
  type PrPollerGuard,
  type PrPollerGuardSignals,
  latchedReadGuards,
} from './pr-poller-guard';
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
    branchUnread?: true;
    hookActionsByTrigger: HookOverrides | null;
    includeCommentCollections: boolean;
  };

export type RepoRefreshRead<I extends PrReadIdentity = PrReadIdentity> =
  PreparedRepoRefresh<I> & {
    trackingData: RepoPrTrackingData | null;
    stands?: PrPollerGuard;
    lapse?: () => void;
  };

export interface SweepReadMark {
  pullRequest: {
    number: number;
    checksInFlight: boolean;
    fingerprint: { status: string; remarks: string };
  } | null;
  fullRead: boolean;
  now: number;
}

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
  ensureTracked(...ids: Ids): RefreshTrackedEntry<S> | undefined;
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
  watchesCommentCollections(
    ...args: [...Ids, target: RepoRefreshTarget]
  ): Promise<boolean>;
  unavailableIdentity(): I;
  readIdentity(): Promise<I>;
  identityCurrent(identity: I): boolean;
  scriptTimeoutMinutes(): Promise<number>;
  applyEmpty(...args: [...Ids, guard: PrPollerGuard]): Promise<S | null>;
  apply(
    ...args: [
      ...Ids,
      reads: RepoRefreshRead<I>[],
      scriptTimeoutMinutes: number,
      guard: PrPollerGuard,
    ]
  ): Promise<S | null>;
  steadyRefreshInterval(status: S | null): number;
  equivalentStatuses(previous: S | null, next: S | null): boolean;
  emitRateLimit(event: PrRateLimitNotice & { message: string }): void;
  warn(message: string, error: unknown): void;
  now(): number;
  readonly guardSignals?: PrPollerGuardSignals;
}

export const worktreeKey = (projectId: string, worktreeId: string): string =>
  `${projectId}/${worktreeId}`;

export const sweptTargetKey = (key: string, repoStorageKey: string): string =>
  `${key}\0${repoStorageKey}`;

type Staged = Map<string, SweptTarget>;

export type RecordedRefresh<S> = (
  bindReadGuard: (readGuard: PrPollerGuard) => void,
) => Promise<S | null>;
type SkipNotice = NonNullable<PrTrackingReadOptions['onCommentFetchSkipped']>;

export interface PrPollerRefresh<S, I extends PrReadIdentity> {
  beginObservation(
    entry: RefreshTrackedEntry<S>,
    guard: PrPollerGuard,
  ): PrPollerGuard;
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
  forgetSweptTargets(key?: string): void;
  readonly sweptTargets: ReadonlyMap<string, SweptTarget>;
  recordedRefresh(
    ...args: [...Ids, refresh: RecordedRefresh<S>, guard: PrPollerGuard]
  ): Promise<S | null>;
  refreshNow(...args: [...Ids, guard: PrPollerGuard]): Promise<S | null>;
  refreshNowReading(
    ...args: [...Ids, guard: PrPollerGuard]
  ): Promise<{ status: S | null; stands: PrPollerGuard }>;
}

export function createPrPollerRefresh<S, I extends PrReadIdentity>(
  ports: PrPollerRefreshPorts<S, I>,
): PrPollerRefresh<S, I> {
  const sweptTargets = new Map<string, SweptTarget>();
  const latest = new WeakMap<RefreshTrackedEntry<S>, symbol>();
  function beginObservation(
    entry: RefreshTrackedEntry<S>,
    guard: PrPollerGuard,
  ): PrPollerGuard {
    if (!guard()) return () => false;
    const generation = Symbol();
    latest.set(entry, generation);
    return () => latest.get(entry) === generation && guard();
  }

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
        const failures: { target: RepoRefreshTarget; error: unknown }[] = [];
        for (const target of targets) {
          let branchName = '';
          let branchUnread = false;
          let remote: GitHubRepositoryRef | null = null;
          try {
            branchName = await ports.currentBranch(target.repoPath);
            if (branchName) remote = await ports.resolveRemote(target.repoPath);
          } catch (error) {
            failures.push({ target, error });
            branchUnread = true;
            branchName = '';
          }
          if (!branchName) {
            prepared.push({
              ...ports.unavailableIdentity(),
              remote: null,
              target,
              branchName,
              ...(branchUnread && { branchUnread }),
              hookActionsByTrigger: null,
              includeCommentCollections: false,
            });
            continue;
          }

          const hookActionsByTrigger = await ports
            .hookActions(projectId, worktreeId, target)
            .catch(() => null);
          const hooksNeedComments =
            hookActionsByTrigger !== null &&
            Array.from(COMMENT_COLLECTION_HOOK_TRIGGERS).some((triggerName) =>
              Array.isArray(hookActionsByTrigger[triggerName]),
            );
          const includeCommentCollections =
            hooksNeedComments ||
            (await ports
              .watchesCommentCollections(projectId, worktreeId, target)
              .catch(() => false));
          prepared.push({
            ...ports.unavailableIdentity(),
            remote,
            target,
            branchName,
            hookActionsByTrigger,
            includeCommentCollections,
          });
        }
        if (failures.length > 0 && !prepared.some((read) => read.branchName))
          throw failures[0].error;
        for (const { target, error } of failures)
          ports.warn(
            `[github-poller] Git could not read repository ${target.repoId ?? target.repoName} of worktree ${worktreeKey(projectId, worktreeId)}`,
            new Error(
              redactRemoteUrlCredentialsInText(
                error instanceof Error ? error.message : String(error),
              ),
            ),
          );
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
        (trackingData.snapshot?.includesComments === true &&
          trackingData.snapshot.includesReviews &&
          trackingData.snapshot.includesReviewComments) ||
        (samePullRequest && previous.includesComments),
    });
  }

  function commitSweptTargets(staged: Staged): void {
    for (const [stateKey, target] of Array.from(staged.entries())) {
      sweptTargets.set(stateKey, target);
    }
  }

  async function readInteractively(
    key: string,
    read: PreparedRepoRefresh<I>,
    staged: Staged,
    readGuard: PrPollerGuard,
    signal: AbortSignal | undefined,
  ): Promise<RepoPrTrackingData> {
    if (!read.remote) {
      return {
        status: null,
        snapshot: null,
        branchName: read.branchName,
        remote: null,
      };
    }
    if (!read.dispatchScope || !read.authenticationScope) {
      throw new Error('GitHub credential unavailable.');
    }
    const trackingData = await ports.reader.fetchRepoPrTrackingDataForRemote(
      read.remote,
      read.branchName,
      {
        includeActivity: true,
        includeCommentCollections: read.includeCommentCollections,
        onCommentFetchSkipped: (message, rateLimit) => {
          if (readGuard()) notifyCommentFetchSkipped(message, rateLimit);
        },
        requestStands: readGuard,
        priority: 'high',
        caller: 'pr-poller',
        dispatchScope: read.dispatchScope,
        ...(signal && { signal }),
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
    guard: PrPollerGuard,
    bindReadGuard: (readGuard: PrPollerGuard) => void,
    signal: AbortSignal | undefined,
  ): Promise<S | null> {
    const scriptTimeoutMinutes = await ports.scriptTimeoutMinutes();
    assertStands(guard);
    const targets = await ports.resolveTargets(projectId, worktreeId);
    assertStands(guard);
    if (targets.length === 0) {
      return ports.applyEmpty(projectId, worktreeId, guard);
    }
    const key = worktreeKey(projectId, worktreeId);
    let prepared = await prepareRepoRefreshes(projectId, worktreeId, targets);
    assertStands(guard);
    if (prepared.some((read) => read.remote !== null)) {
      const identity = await ports.readIdentity();
      assertStands(guard);
      prepared = prepared.map((read) => ({ ...read, ...identity }));
    }
    const readGuards = latchedReadGuards(
      guard,
      (identity: I): boolean => ports.identityCurrent(identity),
      prepared,
    );
    const readsStand = readGuards.all;
    bindReadGuard(readsStand);
    const staged: Staged = new Map();
    const reads: RepoRefreshRead<I>[] = [];
    for (const [index, read] of prepared.entries()) {
      const readGuard = readGuards.each[index];
      assertStands(readGuard);
      reads.push({
        ...read,
        trackingData: read.branchName
          ? await readInteractively(key, read, staged, readGuard, signal)
          : null,
        stands: readGuard,
        lapse: readGuards.lapse,
      });
    }
    assertStands(guard);
    const status = await ports.apply(
      projectId,
      worktreeId,
      reads,
      scriptTimeoutMinutes,
      guard,
    );
    if (readsStand()) commitSweptTargets(staged);
    return status;
  }

  async function recordedRefresh(
    projectId: string,
    worktreeId: string,
    refresh: RecordedRefresh<S>,
    guard: PrPollerGuard,
  ): Promise<S | null> {
    if (!guard()) return null;
    const entry = ports.ensureTracked(projectId, worktreeId);
    if (!entry) return null;
    if (!(await ports.isReadAvailable(projectId, worktreeId))) {
      if (ports.isRemovalPending(projectId, worktreeId))
        ports.stopTracking(projectId, worktreeId);
      return null;
    }
    const superseded = (): boolean =>
      !guard() || ports.trackedEntry(projectId, worktreeId) !== entry;
    if (superseded()) return null;
    const ledgerTarget = { projectId, worktreeId, createdAt: entry.createdAt };
    const previousStatus = entry.lastStatus;
    const attemptedAt = ports.now();
    await ports.ledger
      .record(ledgerTarget, { kind: 'attempt', at: attemptedAt })
      .catch(() => undefined);
    if (superseded()) return null;

    let readGuard: PrPollerGuard = guard;
    try {
      const status = await refresh((narrowed) => {
        readGuard = narrowed;
      });
      if (superseded() || !readGuard()) return null;
      const succeededAt = ports.now();
      const nextDueAt = succeededAt + ports.steadyRefreshInterval(status);
      await ports.ledger
        .record(
          ledgerTarget,
          {
            kind: 'success',
            at: succeededAt,
            dataChanged: !ports.equivalentStatuses(previousStatus, status),
            nextDueAt,
          },
          { stands: () => readGuard() },
        )
        .catch(() => undefined);
      if (superseded()) return null;
      entry.steadyHydrationGeneration += 1;
      entry.steadyHydrationPending = false;
      if (!readGuard()) return null;
      entry.lastCheckedAt = succeededAt;
      entry.steadyDueAt = nextDueAt;
      return status;
    } catch (error) {
      if (superseded() || !readGuard()) return null;
      const failedAt = ports.now();
      const failureEntry = await ports.ledger
        .record(
          ledgerTarget,
          { kind: 'failure', at: failedAt },
          { stands: () => readGuard() },
        )
        .catch(() => null);
      if (superseded() || !readGuard()) return null;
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
    beginObservation,
    notifyCommentFetchSkipped,
    prepareRepoRefreshes,
    rememberRead,
    commitSweptTargets,
    forgetSweptTargets: (key) => {
      if (key === undefined) sweptTargets.clear();
      for (const stateKey of Array.from(sweptTargets.keys()))
        if (stateKey.startsWith(`${key}\0`)) sweptTargets.delete(stateKey);
    },
    sweptTargets,
    recordedRefresh,
    refreshNow: (projectId, worktreeId, guard) =>
      refreshNowReading(projectId, worktreeId, guard).then(
        ({ status, stands }) => (stands() ? status : null),
      ),
    refreshNowReading,
  };

  function refreshNowReading(
    projectId: string,
    worktreeId: string,
    sampled: PrPollerGuard,
  ): Promise<{ status: S | null; stands: PrPollerGuard }> {
    const entry = ports.trackedEntry(projectId, worktreeId);
    const guard: PrPollerGuard = entry
      ? beginObservation(entry, sampled)
      : () => false;
    let readGuard: PrPollerGuard = guard;
    const opened = ports.guardSignals?.open(() => readGuard());
    return recordedRefresh(
      projectId,
      worktreeId,
      (bindReadGuard) =>
        refreshNowCore(
          projectId,
          worktreeId,
          guard,
          (narrowed) => {
            readGuard = narrowed;
            bindReadGuard(narrowed);
          },
          opened?.signal,
        ),
      guard,
    )
      .then((status) => ({ status, stands: () => readGuard() }))
      .finally(() => opened?.close());
  }
}
