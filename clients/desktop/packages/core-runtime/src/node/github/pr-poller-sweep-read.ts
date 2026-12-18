// CAN-9912 L6 ghpoller S3e-1: the PR poller's sweep fetch and per-PR read,
// ported from desktop main/lib/github-pr-sweep.ts (isGitHubRateLimitError,
// fetchPullRequestSweep) and main/lib/github-poller.ts (pauseSweep,
// withCapturedAt, readSwept). Inert until S4: S3d's swept-target cache, the
// read identity, pause and event sink are injected ports, which S3f wires.
import { GitHubBrokerError, isGitHubBrokerError } from './broker/errors';
import type { DaemonGitHubBroker } from './daemon-github-broker';
import {
  hasPendingChecks,
  type PrPollerRateLimit,
} from './pr-poller-scheduler';
import {
  buildPullRequestSweepDocuments,
  decodePullRequestSweepResponse,
  planPullRequestRead,
  type BranchPullRequestLookup,
  type PullRequestFingerprint,
  type PullRequestSweepRemote,
} from './pr-sweep';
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

export function isGitHubRateLimitError(
  error: unknown,
): error is GitHubBrokerError {
  return isGitHubBrokerError(error) && error.code === 'rate_limited';
}

/**
 * True when the scope binds a request to one credential: the broker sends a
 * scope that names neither a stored-token scope nor a `gh` account under
 * whatever credential is current when the request goes out.
 */
export function isBoundDispatchScope(
  scope: PrTrackingDispatchScope | undefined,
): scope is PrTrackingDispatchScope {
  return Boolean(scope?.credentialScope || scope?.githubCliScope);
}

/**
 * Look up the pull request for each branch of one repository, one document
 * per chunk, each in its own poller dispatch under `dispatchScope`, which
 * must bind one credential (else it rejects before sending). A chunk
 * that fails for any reason but a rate limit leaves its branches
 * `unresolved`; a rate limit rejects so the caller backs off instead of
 * falling back to per-pull-request reads. The broker turns a `RATE_LIMITED`
 * body into a rate-limit error and refuses a malformed sweep envelope.
 */
export async function fetchPullRequestSweep(
  broker: Pick<DaemonGitHubBroker, 'dispatch' | 'current'>,
  remote: PullRequestSweepRemote,
  branches: readonly string[],
  options: {
    dispatchScope: PrTrackingDispatchScope | undefined;
    priority?: 'high' | 'normal';
  },
): Promise<Map<string, BranchPullRequestLookup>> {
  const { dispatchScope } = options;
  if (!isBoundDispatchScope(dispatchScope)) {
    throw new Error('GitHub credential unavailable.');
  }
  const lookups = new Map<string, BranchPullRequestLookup>();
  for (const document of buildPullRequestSweepDocuments(remote, branches)) {
    try {
      const response = await broker.dispatch(
        PR_TRACKING_OPERATION,
        () =>
          broker.current().execute(
            async (client) => {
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
      for (const branch of document.branches) {
        lookups.set(branch, { kind: 'unresolved' });
      }
    }
  }
  return lookups;
}

/**
 * The `PreparedRepoRefresh` fields a swept read uses. The swept cache reuses a
 * read only for equal `authenticationScope` and `credentialScope`, so the host
 * must make them name the Cloud account as well as the GitHub credential.
 */
export type SweepRepoRead = PrReadIdentity &
  Pick<
    PreparedRepoRefresh,
    'remote' | 'branchName' | 'includeCommentCollections'
  > & { target: Pick<RepoRefreshTarget, 'repoStorageKey'> };

/** Desktop's `pr_swept` event: the swept pull request and its new status. */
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
  /** The committed swept target for this worktree key and repository. */
  sweptTarget(key: string, repoStorageKey: string): SweptTarget | undefined;
  /** S3d `rememberRead`: stages this read in `staged` for the next sweep. */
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
  /**
   * Rejects when the credential the read was prepared under is gone or has
   * changed, or the broker or Cloud account generation moved since then:
   * desktop's `verifySnapshotReadIdentity` plus its generation recheck, from
   * one sample of the current credential.
   */
  verifyIdentity(read: R): Promise<void>;
  /**
   * Synchronously: the broker credential and Cloud account generations are
   * still the ones `read` was prepared under (desktop's check right before
   * it emits, after the awaited verification).
   */
  isIdentityCurrent(read: R): boolean;
  emitSwept(event: PullRequestSweptEvent): void;
  /** The scheduler's `pauseSweep`. */
  pauseSweep(error: PrPollerRateLimit): void;
  now(): number;
}

export interface PrPollerSweepRead<R extends SweepRepoRead> {
  pauseSweep(error: GitHubBrokerError): void;
  /**
   * Reads one repository of one swept worktree. A `none` lookup records no
   * pull request; `unresolved` reads the branch per pull request; `found`
   * reads only what the sweep shows has moved, reusing the previous read.
   */
  readSwept(
    key: string,
    read: R,
    lookup: BranchPullRequestLookup,
    staged: Map<string, SweptTarget>,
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

  /** Call synchronously right after the last await, before using the read. */
  function assertIdentityCurrent(read: R): void {
    if (!ports.isIdentityCurrent(read)) {
      throw new Error('GitHub acquisition identity changed.');
    }
  }

  async function readSwept(
    key: string,
    read: R,
    lookup: BranchPullRequestLookup,
    staged: Map<string, SweptTarget>,
  ): Promise<RepoPrTrackingData> {
    // The swept-target key joins `key` and the storage key with a NUL; a key
    // that is empty or holds one could name another worktree's target.
    if (key === '' || key.includes('\0')) {
      throw new Error('Invalid worktree key.');
    }
    const now = ports.now();
    const { branchName, remote } = read;
    if (!remote) {
      return { status: null, snapshot: null, branchName, remote: null };
    }
    // Unknown scopes would let the swept cache mix credentials: fail closed.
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
      onCommentFetchSkipped: ports.notifyCommentFetchSkipped,
      priority: 'normal',
      caller: 'pr-poller',
      dispatchScope: read.dispatchScope,
    };
    if (lookup.kind === 'unresolved') {
      const trackingData = await ports.reader.fetchRepoPrTrackingDataForRemote(
        remote,
        branchName,
        options,
      );
      // The apply step verifies again; this keeps a read that crossed an
      // identity change out of the staged cache as well.
      await ports.verifyIdentity(read);
      assertIdentityCurrent(read);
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
    // An unscoped read is never reused: it may not have been made with the
    // credential this one names.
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
    const { trackingData } = result;
    await ports.verifyIdentity(read);
    // No await between this check, the staging and the event.
    assertIdentityCurrent(read);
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
