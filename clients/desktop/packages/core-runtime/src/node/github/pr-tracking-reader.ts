// CAN-9912 S2c: desktop main/lib/github-pr.ts's tracked PR reads over the
// daemon broker's poller dispatch (S1 REST allowlist + GraphQL). No Octokit.
import { isRecord } from '../type-guards';
import type { GitHubBrokerRequestOptions } from './broker/broker';
import { GitHubBrokerError, isGitHubBrokerError } from './broker/errors';
import type {
  DaemonGitHubBroker,
  GitHubDaemonClient,
  GitHubReadResponse,
} from './daemon-github-broker';
import { OPEN_PR_GRAPHQL_STATE_QUERY } from './pr-sweep';
import * as gql from './pr-tracking-graphql';
import * as model from './pr-tracking-model';
import * as snap from './pr-tracking-snapshot';
import type { GitHubRepositoryRef } from './request-handle';

export const PR_TRACKING_OPERATION = 'core.pullRequest.poller.poll' as const;
export const COMMENTS_FETCH_RATE_LIMIT_FLOOR = 10;
const PAGE_SIZE = 100;
const MAX_REST_PAGES = 30;
const READ_TIMEOUT_MS = 30_000;
type Raw = Record<string, unknown>;
type Broker = Pick<DaemonGitHubBroker, 'current'>;
type Read = <T>(
  run: (client: GitHubDaemonClient) => Promise<GitHubReadResponse>,
  isData: (value: unknown) => value is T,
  extra: Partial<GitHubBrokerRequestOptions<T>>,
) => Promise<T>;
type Reader = {
  read: Read;
  get: <T>(path: string, isData: (v: unknown) => v is T) => Promise<T>;
};
type Page = (page: number) => Promise<unknown[]>;
const isArray = (v: unknown): v is unknown[] => Array.isArray(v);
const isDetail = (v: unknown): v is Raw =>
  isRecord(v) && typeof v.number === 'number';
const isCheckRuns = (v: unknown): v is { check_runs: unknown[] } =>
  isRecord(v) && Array.isArray(v.check_runs);
const isBody = (v: unknown): v is unknown => v !== undefined;
const malformed = (what: string): GitHubBrokerError =>
  new GitHubBrokerError('invalid_response', `Malformed ${what}.`);
/** Rate limits (as desktop), credential refusals and aborts end the read. */
const FATAL = /^(?:rate_limited|not_authenticated|credential_reset|cancelled)$/;
export const isPrTrackingFatal = (error: unknown): boolean =>
  isGitHubBrokerError(error) && FATAL.test(error.code);
/** RFC 3986 query encoding: S1's allowlist admits unreserved and `%XX` only. */
const encodeQuery = (value: string): string =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
/** The broker's terminal abort: never retried, and it ends the whole read. */
const readCancelled = (): GitHubBrokerError =>
  new GitHubBrokerError('cancelled', 'The PR read no longer stands.');
const readStands = (options?: snap.PrTrackingReadOptions): boolean =>
  !options?.signal?.aborted &&
  (!options?.requestStands || options.requestStands());
/** One logical read's requests; `get` revalidates by path with the ETag cache. */
function readerFor(
  broker: Broker,
  options?: snap.PrTrackingReadOptions,
): Reader {
  const requestStands = options?.requestStands;
  const read: Read = async (run, isData, extra) => {
    if (!readStands(options)) throw readCancelled();
    try {
      const result = await broker.current().execute(
        async (client) => {
          // Before the request; the transport checks again right before it
          // sends, after its credential wait.
          if (!readStands(options)) throw readCancelled();
          const { status, headers, data } = await run(client);
          if (status === 200 && !isData(data)) throw malformed('read');
          return { status, headers, data: data as never };
        },
        {
          priority: options?.priority === 'high' ? 'interactive' : 'background',
          operation: 'read',
          idempotency: 'safe',
          timeoutMs: READ_TIMEOUT_MS,
          ...(options?.caller ? { caller: options.caller } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
          ...extra,
          // A guarded read is never shared: each caller's request runs under
          // its own guard (the ETag cache still serves it).
          ...(requestStands ? { requestStands, coalesce: false as const } : {}),
        },
      );
      if (!readStands(options)) throw readCancelled();
      return result.data;
    } catch (error) {
      // An abort the broker saw as a network failure is still the read's
      // own cancellation: terminal, so no optional collection swallows it.
      if (!readStands(options)) throw readCancelled();
      throw error;
    }
  };
  const get: Reader['get'] = (path, isData) =>
    read((c) => c.send({ method: 'GET', path }), isData, {
      resourceKey: path,
      conditional: true,
      isCachedData: isData,
    });
  return { read, get };
}
async function paginate(fetchPage: Page): Promise<unknown[]> {
  const items: unknown[] = [];
  for (let page = 1; page <= MAX_REST_PAGES; page += 1) {
    const pageItems = await fetchPage(page);
    items.push(...pageItems);
    if (pageItems.length < PAGE_SIZE) return items;
  }
  throw malformed('collection past the page cap');
}
async function collection(
  enabled: boolean,
  fetchPage: Page,
): Promise<{ items: unknown[]; isComplete: boolean }> {
  if (!enabled) return { items: [], isComplete: false };
  try {
    return { items: await paginate(fetchPage), isComplete: true };
  } catch (error) {
    if (isPrTrackingFatal(error)) throw error;
    return { items: [], isComplete: false };
  }
}
/** Open PR thread/queue state; `undefined` + `incomplete` when unreadable. */
async function fetchOpenPrGraphQlState(
  { read }: Reader,
  remote: GitHubRepositoryRef,
  prNumber: number,
): Promise<gql.OpenPrGraphQlState> {
  let progress = gql.initialOpenPrGraphQlProgress();
  try {
    let cursor: string | null = null;
    // Defensive page cap; PRs almost never have more than a few hundred threads.
    for (let page = 0; page < gql.OPEN_PR_GRAPHQL_MAX_PAGES; page += 1) {
      const withQueueEvents = page === 0;
      const { owner, repo } = remote;
      const variables = { owner, repo, number: prNumber, cursor };
      const body = await read(
        (c) =>
          c.request('POST /graphql', {
            query: OPEN_PR_GRAPHQL_STATE_QUERY,
            variables: { ...variables, withQueueEvents },
          }),
        isBody,
        { resource: 'graphql' },
      );
      // octokit.graphql rejects any `errors`; page 0 salvages queueEvents-only.
      const errors = isRecord(body) ? body.errors : undefined;
      const salvaged =
        errors !== undefined && withQueueEvents
          ? gql.salvageQueueEventsErrorData(body)
          : null;
      if (errors !== undefined && !salvaged) throw malformed('GraphQL read');
      const result = gql.applyOpenPrGraphQlPage(
        progress,
        page,
        salvaged ?? (isRecord(body) ? body.data : undefined),
        salvaged !== null,
        new Date().toISOString(),
      );
      if (result.done) return result.state;
      progress = result.progress;
      cursor = result.cursor;
    }
    return gql.finishOpenPrGraphQlState(progress, true);
  } catch (error) {
    if (isPrTrackingFatal(error)) throw error;
    return gql.unknownOpenPrGraphQlState(progress);
  }
}
async function readTrackedPullRequest(
  broker: Broker,
  remote: GitHubRepositoryRef,
  branchName: string,
  pr: model.GitHubPullRequestListItem,
  options?: snap.PrTrackingReadOptions,
  reuseGraphQlState?: gql.OpenPrGraphQlState,
): Promise<snap.TrackedPullRequestRead> {
  const reader = readerFor(broker, options);
  const repo = `${remote.owner}/${remote.repo}`;
  const base = `/repos/${repo}`;
  const page =
    (path: string): Page =>
    (n) =>
      reader.get(`${base}/${path}?per_page=${PAGE_SIZE}&page=${n}`, isArray);
  const reviewPage = page(`pulls/${pr.number}/reviews`);
  const checksPath = `commits/${pr.head.sha}/check-runs?per_page=${PAGE_SIZE}`;
  const [detailsResult, checkRunsResult, reviewsResult] =
    await Promise.allSettled([
      reader.get(`${base}/pulls/${pr.number}`, isDetail),
      reader.get(`${base}/${checksPath}`, isCheckRuns),
      paginate(reviewPage),
    ]);
  // A degraded read would make the next good read look like a new PR.
  for (const result of [detailsResult, checkRunsResult, reviewsResult]) {
    if (result.status === 'rejected' && isPrTrackingFatal(result.reason))
      throw result.reason;
  }
  const details =
    detailsResult.status === 'fulfilled' ? detailsResult.value : null;
  // Checks read for a head the details no longer name are dropped, incomplete.
  const checksOk =
    checkRunsResult.status === 'fulfilled' &&
    (details === null ||
      (isRecord(details.head) && details.head.sha === pr.head.sha));
  const checkRuns = checksOk
    ? checkRunsResult.value.check_runs.filter(isRecord)
    : [];
  const reviews =
    reviewsResult.status === 'fulfilled'
      ? reviewsResult.value.filter(isRecord)
      : [];
  const filteredChecks = model.dedupeCheckRuns(
    checkRuns
      .map(model.toCheckRunRecord)
      .filter((r): r is model.GitHubCheckRunRecord => r !== null)
      .filter((r) => !model.isInternalCheck(r.name)),
  );
  const checkDetails = filteredChecks.map(model.mapCheckRunToDetail);
  const reviewers = model.reduceReviewers(reviews);
  const status =
    details === null
      ? snap.buildFallbackPrStatus({ pr, checkDetails, reviewers })
      : snap.buildPrStatus({
          pr: details,
          fallback: pr,
          checkDetails,
          reviewers,
        });
  if (details === null) {
    return {
      trackingData: { status, snapshot: null, branchName, remote },
      complete: false,
    };
  }
  const shouldFetchComments = options?.includeCommentCollections === true;
  // A 304 replays the cached response's headers, so read GitHub's latest
  // count from the broker rather than from the details response.
  const quota = broker.current().currentQuota();
  const canFetchComments =
    shouldFetchComments &&
    (quota === undefined || quota.remaining > COMMENTS_FETCH_RATE_LIMIT_FLOOR);
  if (shouldFetchComments && !canFetchComments && quota) {
    const now = Date.now();
    const retryAtMs = Math.max(now, quota.resetAtMs + 1000);
    options?.onCommentFetchSkipped?.(
      `Skipped GitHub comment fetches for ${repo}#${pr.number} because the API rate-limit budget is low.`,
      {
        kind: 'primary',
        retryAt: new Date(retryAtMs).toISOString(),
        retryAfterSeconds: Math.ceil((retryAtMs - now) / 1000),
        resource: quota.resource,
      },
    );
  }
  const [pagedReviews, issueComments, reviewComments] = await Promise.all([
    collection(canFetchComments, reviewPage),
    collection(canFetchComments, page(`issues/${pr.number}/comments`)),
    collection(canFetchComments, page(`pulls/${pr.number}/comments`)),
  ]);
  const snapshot = snap.buildPersistedPrSnapshot({
    remote,
    branchName,
    pr,
    prDetails: details,
    filteredChecks,
    issueComments,
    reviews: pagedReviews,
    reviewComments,
  });
  // Fetched last so it never shifts the ordered REST/comment requests above.
  // Closed/merged PRs skip the GraphQL call. Drafts read it for queue hooks
  // only (a draft conversion dequeues); their status output stays unchanged.
  let graphQlComplete = true;
  if (status.state === 'open' || status.state === 'draft') {
    const graphQlState =
      reuseGraphQlState ??
      (await fetchOpenPrGraphQlState(reader, remote, pr.number));
    graphQlComplete = graphQlState.incomplete !== true;
    if (status.state === 'open') {
      status.unresolvedReviewThreadCount =
        graphQlState.unresolvedReviewThreadCount;
      if (graphQlState.mergeQueue) status.mergeQueue = graphQlState.mergeQueue;
    }
    if (graphQlState.mergeQueueSnapshot)
      snapshot.mergeQueue = graphQlState.mergeQueueSnapshot;
  }
  return {
    trackingData: { status, snapshot, branchName, remote },
    complete:
      graphQlComplete &&
      checksOk &&
      reviewsResult.status === 'fulfilled' &&
      (!shouldFetchComments ||
        (snapshot.includesReviews &&
          snapshot.includesComments &&
          snapshot.includesReviewComments)),
  };
}
/**
 * The poller's tracked pull request reader. Each call is one poller dispatch
 * under `options.dispatchScope`, or the scope `resolveScope` samples when the
 * caller brings none.
 */
export function createPrTrackingReader(deps: {
  readonly broker: Pick<DaemonGitHubBroker, 'dispatch' | 'current'>;
  readonly resolveScope: () => Promise<snap.PrTrackingDispatchScope>;
}): snap.PrTrackingReader {
  const { broker } = deps;
  const dispatch = async <T>(
    options: snap.PrTrackingReadOptions | undefined,
    run: () => Promise<T>,
  ): Promise<T> => {
    const scope = options?.dispatchScope ?? (await deps.resolveScope());
    const read = await broker.dispatch(PR_TRACKING_OPERATION, run, scope);
    // An aborted read never yields data.
    if (!readStands(options)) throw readCancelled();
    return read;
  };
  return {
    fetchRepoPrTrackingDataForRemote: (remote, branchName, options) =>
      dispatch(options, async () => {
        const { get } = readerFor(broker, options);
        const repo = `${remote.owner}/${remote.repo}`;
        const head = encodeQuery(`${remote.owner}:${branchName}`);
        const list = (state: 'open' | 'all'): Promise<unknown[]> =>
          get(
            `/repos/${repo}/pulls?head=${head}&state=${state}&per_page=1`,
            isArray,
          );
        const open = await list('open');
        const pulls = open.length > 0 ? open : await list('all');
        if (pulls.length === 0)
          return { status: null, snapshot: null, branchName, remote };
        const pr = snap.toPullRequestListItem(pulls[0]);
        if (!pr) throw malformed('pull request list');
        return (
          await readTrackedPullRequest(broker, remote, branchName, pr, options)
        ).trackingData;
      }),
    fetchTrackedPullRequestData: ({ pullRequest: seed, ...args }) =>
      dispatch(args.options, () =>
        readTrackedPullRequest(
          broker,
          args.remote,
          args.branchName,
          {
            number: seed.number,
            html_url: seed.url,
            title: seed.title,
            created_at: seed.createdAt,
            merged_at: seed.mergedAt,
            draft: seed.isDraft,
            state: seed.state === 'open' ? 'open' : 'closed',
            base: { ref: seed.baseRefName },
            head: { sha: seed.headSha },
            updated_at: seed.updatedAt,
          },
          args.options,
          args.reuseGraphQlState,
        ),
      ),
  };
}
