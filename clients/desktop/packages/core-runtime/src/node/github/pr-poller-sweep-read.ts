import { GitHubBrokerError, isGitHubBrokerError } from './broker/errors';
import type { DaemonGitHubBroker } from './daemon-github-broker';
import {
  hasPendingChecks,
  type PrPollerRateLimit,
} from './pr-poller-scheduler';
import {
  buildPullRequestSweepDocuments,
  PULL_REQUEST_SWEEP_CHUNK_SIZE,
  decodePullRequestSweepResponse,
  planPullRequestRead,
  type BranchPullRequestLookup,
  type PullRequestFingerprint,
  type PullRequestSweepRemote,
} from './pr-sweep';
import {
  assertStands,
  latchedPrPollerGuard,
  PR_POLLER_STALE_READ_MESSAGE,
  type PrPollerGuard,
} from './pr-poller-guard';
import { withRelatedPullRequests } from './pr-related';
import { reusablePrGraphQlState } from './pr-tracking-graphql';
import type {
  PreparedRepoRefresh,
  PrReadIdentity,
  RepoRefreshTarget,
  SweepReadMark,
  SweptTarget,
} from './pr-poller-refresh';
import type { PrStatusData, RepoPrTrackingData } from './pr-tracking-model';
import { PR_TRACKING_OPERATION } from './pr-tracking-reader';
import type {
  PrTrackingDispatchScope,
  PrTrackingReadOptions,
  PrTrackingReader,
} from './pr-tracking-snapshot';

const SWEEP_TIMEOUT_MS = 30_000;

const chunkCancelled = (): GitHubBrokerError =>
  new GitHubBrokerError('cancelled', PR_POLLER_STALE_READ_MESSAGE);

export function isGitHubRateLimitError(
  error: unknown,
): error is GitHubBrokerError {
  return isGitHubBrokerError(error) && error.code === 'rate_limited';
}

export function isBoundDispatchScope(
  scope: PrTrackingDispatchScope | undefined,
): scope is PrTrackingDispatchScope {
  return Boolean(scope?.credentialScope || scope?.githubCliScope);
}

export async function fetchPullRequestSweep(
  broker: Pick<DaemonGitHubBroker, 'dispatch' | 'current'>,
  remote: PullRequestSweepRemote,
  branches: readonly string[],
  options: {
    dispatchScope: PrTrackingDispatchScope | undefined;
    priority?: 'high' | 'normal';
    branchStands?: (branch: string) => boolean;
    openSignal?: (stands: () => boolean) => {
      signal: AbortSignal;
      close(): void;
    };
  },
): Promise<Map<string, BranchPullRequestLookup>> {
  const { dispatchScope, branchStands } = options;
  if (!isBoundDispatchScope(dispatchScope)) {
    throw new Error('GitHub credential unavailable.');
  }
  const lookups = new Map<string, BranchPullRequestLookup>();
  const pending = Array.from(new Set(branches)).reverse();
  while (pending.length > 0) {
    const live: string[] = [];
    while (pending.length && live.length < PULL_REQUEST_SWEEP_CHUNK_SIZE) {
      const branch = pending.pop();
      if (branch !== undefined && (!branchStands || branchStands(branch)))
        live.push(branch);
    }
    const [document] = buildPullRequestSweepDocuments(remote, live);
    if (!document) break;
    const chunkStands = (): boolean =>
      !branchStands || document.branches.every(branchStands);
    const opened = options.openSignal?.(chunkStands);
    try {
      const response = await broker.dispatch(
        PR_TRACKING_OPERATION,
        () =>
          broker.current().execute(
            async (client) => {
              if (!chunkStands()) throw chunkCancelled();
              const raw = await client.request('POST /graphql', {
                query: document.query,
                variables: document.variables,
              });
              if (raw.status !== 200) {
                throw new GitHubBrokerError(
                  'invalid_response',
                  `Pull request sweep answered ${raw.status}.`,
                  { status: raw.status },
                );
              }
              return raw;
            },
            {
              priority:
                options.priority === 'high' ? 'interactive' : 'background',
              operation: 'read',
              idempotency: 'safe',
              timeoutMs: SWEEP_TIMEOUT_MS,
              resource: 'graphql',
              caller: 'pr-poller',
              requestStands: chunkStands,
              ...(opened && { signal: opened.signal }),
            },
          ),
        dispatchScope,
      );
      decodePullRequestSweepResponse(
        response.data,
        document,
        remote.owner,
      ).forEach((lookup, branch) => lookups.set(branch, lookup));
    } catch (error) {
      if (isGitHubRateLimitError(error)) throw error;
      if (!chunkStands()) {
        pending.push(...live.reverse());
        continue;
      }
      for (const branch of document.branches) {
        lookups.set(branch, { kind: 'unresolved' });
      }
    } finally {
      opened?.close();
    }
  }
  return lookups;
}

export type SweepRepoRead = PrReadIdentity &
  Pick<
    PreparedRepoRefresh,
    'remote' | 'branchName' | 'includeCommentCollections'
  > & { target: Pick<RepoRefreshTarget, 'repoStorageKey'> };

export interface PullRequestSweptEvent {
  owner: string;
  repo: string;
  number: number;
  fingerprint: PullRequestFingerprint;
  status?: PrStatusData;
}

export interface PrPollerSweepReadPorts<R extends SweepRepoRead> {
  readonly reader: Pick<
    PrTrackingReader,
    'fetchRepoPrTrackingDataForRemote' | 'fetchTrackedPullRequestData'
  >;
  sweptTarget(key: string, repoStorageKey: string): SweptTarget | undefined;
  rememberRead(
    key: string,
    read: R,
    trackingData: RepoPrTrackingData,
    mark: SweepReadMark,
    staged: Map<string, SweptTarget>,
  ): void;
  notifyCommentFetchSkipped: NonNullable<
    PrTrackingReadOptions['onCommentFetchSkipped']
  >;
  verifyIdentity(read: R): Promise<void>;
  isIdentityCurrent(read: R): boolean;
  emitSwept(event: PullRequestSweptEvent): void;
  pauseSweep(error: PrPollerRateLimit): void;
  now(): number;
}

export interface PrPollerSweepRead<R extends SweepRepoRead> {
  pauseSweep(error: GitHubBrokerError): void;
  readSwept(
    key: string,
    read: R,
    lookup: BranchPullRequestLookup,
    staged: Map<string, SweptTarget>,
    guard: PrPollerGuard,
    signal?: AbortSignal,
    lapse?: () => void,
  ): Promise<RepoPrTrackingData>;
}

export function withCapturedAt(
  trackingData: RepoPrTrackingData,
  now: number,
): RepoPrTrackingData {
  return trackingData.snapshot
    ? {
        ...trackingData,
        snapshot: {
          ...trackingData.snapshot,
          capturedAt: new Date(now).toISOString(),
        },
      }
    : trackingData;
}

export function createPrPollerSweepRead<R extends SweepRepoRead>(
  ports: PrPollerSweepReadPorts<R>,
): PrPollerSweepRead<R> {
  function pauseSweep(error: GitHubBrokerError): void {
    ports.pauseSweep({ retryAt: error.retryAt });
  }

  function identityStands(read: R, lapse?: () => void): boolean {
    if (ports.isIdentityCurrent(read)) return true;
    lapse?.();
    return false;
  }

  function assertIdentityCurrent(read: R, lapse?: () => void): void {
    if (!identityStands(read, lapse)) {
      throw new Error('GitHub acquisition identity changed.');
    }
  }

  async function verify(read: R, lapse?: () => void): Promise<void> {
    try {
      await ports.verifyIdentity(read);
    } catch (error) {
      lapse?.();
      throw error;
    }
  }

  async function readSwept(
    key: string,
    read: R,
    lookup: BranchPullRequestLookup,
    staged: Map<string, SweptTarget>,
    guard: PrPollerGuard,
    signal?: AbortSignal,
    lapse?: () => void,
  ): Promise<RepoPrTrackingData> {
    assertStands(guard);
    const readGuard = latchedPrPollerGuard(
      () => guard() && identityStands(read, lapse),
    );
    if (key === '' || key.includes('\0')) {
      throw new Error('Invalid worktree key.');
    }
    const now = ports.now();
    const { branchName, remote } = read;
    if (!remote) {
      return { status: null, snapshot: null, branchName, remote: null };
    }
    if (
      !isBoundDispatchScope(read.dispatchScope) ||
      !read.authenticationScope
    ) {
      throw new Error('GitHub credential unavailable.');
    }
    if (lookup.kind === 'none') {
      const trackingData: RepoPrTrackingData = {
        status: null,
        snapshot: null,
        branchName,
        remote,
      };
      ports.rememberRead(
        key,
        read,
        trackingData,
        { pullRequest: null, fullRead: true, now },
        staged,
      );
      return trackingData;
    }
    const options: PrTrackingReadOptions = {
      includeCommentCollections: read.includeCommentCollections,
      onCommentFetchSkipped: (message, rateLimit) => {
        if (readGuard()) ports.notifyCommentFetchSkipped(message, rateLimit);
      },
      priority: 'normal',
      caller: 'pr-poller',
      dispatchScope: read.dispatchScope,
      ...(signal && { signal }),
      requestStands: readGuard,
    };
    if (lookup.kind === 'unresolved') {
      const trackingData = await ports.reader.fetchRepoPrTrackingDataForRemote(
        remote,
        branchName,
        { ...options, includeActivity: true },
      );
      await verify(read, lapse);
      assertIdentityCurrent(read, lapse);
      assertStands(guard);
      assertStands(readGuard);
      ports.rememberRead(
        key,
        read,
        trackingData,
        { pullRequest: null, fullRead: true, now },
        staged,
      );
      return trackingData;
    }

    const { pullRequest } = lookup;
    const stored = ports.sweptTarget(key, read.target.repoStorageKey);
    const previous =
      stored &&
      read.credentialScope !== undefined &&
      stored.authenticationScope === read.authenticationScope &&
      stored.credentialScope === read.credentialScope &&
      stored.branchName === branchName &&
      stored.pullRequestNumber === pullRequest.number
        ? stored
        : null;
    const plan = planPullRequestRead({
      previous: previous
        ? {
            number: pullRequest.number,
            fingerprint: previous.fingerprint,
            checksInFlight:
              previous.checksInFlight ||
              hasPendingChecks(previous.trackingData.status),
            lastFullReadAt: previous.lastFullReadAt,
            includesComments: previous.includesComments,
          }
        : null,
      current: pullRequest,
      needsComments: read.includeCommentCollections,
      now,
    });
    const result =
      previous && !plan.read
        ? {
            trackingData: withCapturedAt(previous.trackingData, now),
            complete: true,
          }
        : await ports.reader.fetchTrackedPullRequestData({
            remote,
            branchName,
            pullRequest,
            options: { ...options, includeCommentCollections: plan.comments },
            ...(previous && !plan.graphQl
              ? {
                  reuseGraphQlState: reusablePrGraphQlState(
                    previous.trackingData,
                  ),
                }
              : {}),
          });
    const trackingData = withRelatedPullRequests(
      result.trackingData,
      lookup.relatedPullRequests,
    );
    await verify(read, lapse);
    assertIdentityCurrent(read, lapse);
    assertStands(guard);
    assertStands(readGuard);
    ports.rememberRead(
      key,
      read,
      trackingData,
      {
        pullRequest: result.complete ? pullRequest : null,
        fullRead: plan.full,
        now,
      },
      staged,
    );
    ports.emitSwept({
      owner: remote.owner,
      repo: remote.repo,
      number: pullRequest.number,
      fingerprint: pullRequest.fingerprint,
      ...(trackingData.status ? { status: trackingData.status } : {}),
    });
    return trackingData;
  }

  return { pauseSweep, readSwept };
}
