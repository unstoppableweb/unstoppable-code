import { MERGED_REASON_HOLD_MIN_AGE_MS } from '@canopy/desktop-shared/lib/pr-merge-queue';
import type { GitHubPullRequestSnapshot } from '@canopy/desktop-shared/types/github-watchers';
import type {
  PrMergeQueueCursor,
  PrMergeQueueHistory,
} from '@canopy/desktop-shared/types/github';
import { withJitter } from '@canopy/core-runtime/node/github/broker/rate-limit';
import {
  GITHUB_PULL_REQUEST_WATCHER_MAX_AGE_MS,
  readGitHubPullRequestForWatcher,
} from './github-pr-read-model';
import {
  GitHubResourceObserver,
  githubResourceNextDelayMs,
  type GitHubObservedResource,
  type GitHubResourceAdapter,
} from './github-resource-observer';

export const GITHUB_PULL_REQUEST_POLL_DELAY_MS = 45_000;

export interface GitHubPullRequestWatcherSubscription {
  watcherId: string;
  delivering?: boolean;
  repository: string;
  number: number;
  last: GitHubPullRequestSnapshot;
  queueCursor?: PrMergeQueueCursor;
}

export type GitHubPullRequestObservationItem =
  | {
      kind: 'snapshot';
      subscriberIds: readonly string[];
      repository: string;
      number: number;
      snapshot: GitHubPullRequestSnapshot;
      queueHistory: PrMergeQueueHistory;
    }
  | {
      kind: 'source_failure';
      subscriberIds: readonly string[];
      repository: string;
      number: number;
      observedAt: string;
    }
  | {
      kind: 'rate_limited';
      subscriberIds: readonly string[];
      repository: string;
      number: number;
      retryAt: string;
    };

export interface GitHubPullRequestObservation {
  observations: GitHubPullRequestObservationItem[];
}

interface ObservedPullRequest extends GitHubObservedResource<GitHubPullRequestWatcherSubscription> {
  repository: string;
  number: number;
  queueHistoryFrom?: number;
}

export function githubPullRequestResourceKey(target: {
  repository: string;
  number: number;
}): string {
  return `pr:${target.repository}#${target.number}`;
}

function queueHistoryAnchor(
  cursor: PrMergeQueueCursor | undefined,
): number | undefined {
  const count = cursor?.count;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    return undefined;
  }
  return Math.max(count - 1, 0);
}

export function githubPullRequestQueueHistoryFrom(
  subscriptions: readonly GitHubPullRequestWatcherSubscription[],
): number | undefined {
  let floor: number | undefined;
  for (const { queueCursor } of subscriptions) {
    const anchor = queueHistoryAnchor(queueCursor);
    if (anchor !== undefined && (floor === undefined || anchor < floor)) {
      floor = anchor;
    }
  }
  return floor;
}

function coveredSubscriberIds(
  subscribers: ReadonlyMap<string, GitHubPullRequestWatcherSubscription>,
  historyFrom: number | undefined,
  snapshot: GitHubPullRequestSnapshot,
  queueHistory: PrMergeQueueHistory,
): string[] {
  return Array.from(subscribers)
    .filter(([, { queueCursor, delivering }]) => {
      const anchor = queueHistoryAnchor(queueCursor);
      return (
        anchor === undefined ||
        (historyFrom !== undefined && anchor >= historyFrom) ||
        (delivering === true &&
          (snapshot.state !== 'open' ||
            (queueHistory.status === 'complete' &&
              anchor >= queueHistory.firstIndex)))
      );
    })
    .map(([watcherId]) => watcherId);
}

export function githubPullRequestReadMaxAgeMs(
  subscribers: readonly GitHubPullRequestWatcherSubscription[],
  now: number,
): number {
  let newest = Number.NEGATIVE_INFINITY;
  for (const { last } of subscribers) {
    const observedAt = Date.parse(last.observedAt);
    if (Number.isFinite(observedAt) && observedAt > newest) {
      newest = observedAt;
    }
  }
  return Math.min(
    GITHUB_PULL_REQUEST_WATCHER_MAX_AGE_MS,
    Math.max(0, now - newest),
  );
}

const pullRequestAdapter: GitHubResourceAdapter<
  GitHubPullRequestWatcherSubscription,
  ObservedPullRequest,
  GitHubPullRequestObservationItem
> = {
  resourceKey: githubPullRequestResourceKey,
  createResource: (key, entries, subscribers, now) => ({
    key,
    repository: entries[0].repository,
    number: entries[0].number,
    queueHistoryFrom: githubPullRequestQueueHistoryFrom(entries),
    subscribers,
    dueAt: now + withJitter(GITHUB_PULL_REQUEST_POLL_DELAY_MS),
    errorCount: 0,
    inFlight: false,
  }),
  refreshResource: (resource, entries) => {
    resource.queueHistoryFrom = githubPullRequestQueueHistoryFrom(entries);
  },
  observe: async (resource, signal, isCurrent) => {
    const historyFrom = resource.queueHistoryFrom;
    const { snapshot, queueHistory } = await readGitHubPullRequestForWatcher({
      repository: resource.repository,
      number: resource.number,
      priority: 'watcher',
      caller: 'pr-observer',
      signal,
      maxAgeMs: githubPullRequestReadMaxAgeMs(
        Array.from(resource.subscribers.values()),
        Date.now(),
      ),
      ...(historyFrom === undefined ? {} : { queueHistoryFrom: historyFrom }),
    });
    if (!isCurrent()) return [];
    resource.errorCount = 0;
    resource.dueAt =
      Date.now() + githubResourceNextDelayMs(GITHUB_PULL_REQUEST_POLL_DELAY_MS);
    const subscriberIds = coveredSubscriberIds(
      resource.subscribers,
      historyFrom,
      snapshot,
      queueHistory,
    );
    if (subscriberIds.length === 0) return [];
    return [
      {
        kind: 'snapshot',
        subscriberIds,
        repository: resource.repository,
        number: resource.number,
        snapshot,
        queueHistory,
      },
    ];
  },
  settles: (observation) =>
    observation.kind === 'snapshot' &&
    (observation.snapshot.state === 'merged'
      ? observation.snapshot.mergedAt !== null
      : observation.snapshot.state === 'closed' &&
        observation.snapshot.closedAt !== null),
  dueByTime: (observation) => {
    if (observation.kind !== 'snapshot') return 0;
    const readAt = Date.parse(observation.snapshot.observedAt);
    const { queueHistory } = observation;
    if (queueHistory.status !== 'complete' || queueHistory.firstIndex > 0)
      return readAt;
    return queueHistory.events.filter(
      ({ createdAt }) =>
        readAt - Date.parse(createdAt) >= MERGED_REASON_HOLD_MIN_AGE_MS,
    ).length;
  },
  sourceFailure: (resource) => [
    {
      kind: 'source_failure',
      subscriberIds: Array.from(resource.subscribers.keys()),
      repository: resource.repository,
      number: resource.number,
      observedAt: new Date().toISOString(),
    },
  ],
  rateLimited: (resource, retryAt, subscriberIds) => [
    {
      kind: 'rate_limited',
      subscriberIds: subscriberIds ?? Array.from(resource.subscribers.keys()),
      repository: resource.repository,
      number: resource.number,
      retryAt: new Date(retryAt).toISOString(),
    },
  ],
};

export class GitHubPullRequestObserver extends GitHubResourceObserver<
  GitHubPullRequestWatcherSubscription,
  ObservedPullRequest,
  GitHubPullRequestObservationItem
> {
  constructor() {
    super(pullRequestAdapter);
  }
}

let singleton: GitHubPullRequestObserver | null = null;

export function getGitHubPullRequestObserver(): GitHubPullRequestObserver {
  singleton ??= new GitHubPullRequestObserver();
  return singleton;
}
