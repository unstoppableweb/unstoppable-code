import type {
  GitHubActorSnapshot,
  GitHubIssueCommentSnapshot,
  GitHubLabelSnapshot,
  GitHubMergeConflictSnapshot,
  GitHubReviewCommentSnapshot,
  GitHubReviewSnapshot,
  PersistedPrSnapshotFileV1,
  PrMergeQueueSnapshot,
} from '@canopy/protocol/github-pr-state';
import { isRecord } from '../type-guards';
import {
  deriveOverallCheckStatus,
  deriveOverallReviewStatus,
  mapCheckRunToSnapshot,
  PR_BODY_MAX_LENGTH,
  toCheckRunRecord,
  type CheckDetail,
  type GitHubCheckRunRecord,
  type GitHubPullRequestListItem,
  type PrLabel,
  type PrMergeQueueStatus,
  type PrState,
  type PrStatusData,
  type RepoPrTrackingData,
  type ReviewerInfo,
} from './pr-tracking-model';
import type { GitHubRepositoryRef } from './request-handle';

export interface PrRateLimitNotice {
  kind: 'primary' | 'secondary';
  retryAt: string;
  retryAfterSeconds: number;
  resource?: string;
}
export interface TrackedPullRequestRead {
  trackingData: RepoPrTrackingData;
  complete: boolean;
}
export interface PrTrackingDispatchScope {
  readonly githubCliScope?: string;
  readonly credentialScope?: string;
}
export interface PrTrackingReadOptions {
  includeCommentCollections?: boolean;
  onCommentFetchSkipped?: (
    message: string,
    rateLimit?: PrRateLimitNotice,
  ) => void;
  priority?: 'high' | 'normal';
  caller?: string;
  signal?: AbortSignal;
  /**
   * Checked where each GitHub request of the read is actually made (and
   * again before its data is used): once false, nothing more is sent and
   * the read aborts. It needs no notification from anyone.
   */
  requestStands?: () => boolean;
  dispatchScope?: PrTrackingDispatchScope;
}
export interface TrackedPullRequestSeed {
  number: number;
  url: string;
  title: string;
  state: 'open' | 'closed' | 'merged';
  isDraft: boolean;
  headSha: string;
  baseRefName: string;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
}
export interface PrTrackingReader {
  fetchRepoPrTrackingDataForRemote(
    remote: GitHubRepositoryRef,
    branchName: string,
    options?: PrTrackingReadOptions,
  ): Promise<RepoPrTrackingData>;
  fetchTrackedPullRequestData(args: {
    remote: GitHubRepositoryRef;
    branchName: string;
    pullRequest: TrackedPullRequestSeed;
    options?: PrTrackingReadOptions;
    reuseGraphQlState?: {
      unresolvedReviewThreadCount: number | undefined;
      mergeQueue: PrMergeQueueStatus | undefined;
      mergeQueueSnapshot: PrMergeQueueSnapshot | undefined;
      incomplete?: true;
    };
  }): Promise<TrackedPullRequestRead>;
}
type RawRec = Record<string, unknown>;
type SnapshotCollection = { items: unknown; isComplete: boolean };
type ConflictInput = { mergeable?: unknown; mergeable_state?: unknown };
type PrStateInput = { merged_at?: unknown; draft?: unknown; state?: unknown };
type StatusBase = { checkDetails: CheckDetail[]; reviewers: ReviewerInfo[] };
type ListFallback = GitHubPullRequestListItem | RawRec;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? (v === 0 ? 0 : v) : null;
const posInt = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
const bool = (v: unknown): boolean | null =>
  typeof v === 'boolean' ? v : null;
const rec = (v: unknown): RawRec | null => (isRecord(v) ? v : null);
const recs = (v: unknown): RawRec[] =>
  Array.isArray(v) ? v.filter(isRecord) : [];
const sumCounts = (a: unknown, b: unknown): number => {
  const total = (posInt(a) ?? 0) + (posInt(b) ?? 0);
  return Number.isSafeInteger(total) ? total : 0;
};
const mapActors = (raw: unknown): GitHubActorSnapshot[] =>
  recs(raw)
    .map(mapActor)
    .filter((a): a is GitHubActorSnapshot => a !== null);
function mapById<T extends { id: number }>(
  raw: unknown,
  map: (item: RawRec, id: number) => T,
): { items: T[]; rejected: boolean } {
  if (!Array.isArray(raw)) return { items: [], rejected: true };
  const items: T[] = [];
  let rejected = false;
  for (const entry of raw) {
    const item = rec(entry);
    const id = item ? num(item.id) : null;
    if (item && id !== null) items.push(map(item, id));
    else rejected = true;
  }
  return { items: items.sort((a, b) => a.id - b.id), rejected };
}
function buildBaseStatus(
  src: RawRec,
  fb: RawRec | null,
  { checkDetails, reviewers }: StatusBase,
): PrStatusData {
  const headSha = str(rec(src.head)?.sha);
  const baseRef = str(rec(src.base)?.ref);
  return {
    prNumber: num(src.number) ?? num(fb?.number) ?? 0,
    prUrl: str(src.html_url) ?? str(fb?.html_url) ?? '',
    ...(headSha ? { headSha } : {}),
    ...(baseRef ? { baseRefName: baseRef } : {}),
    state: getPrState(src),
    title: str(src.title) ?? str(fb?.title) ?? '',
    checkStatus: deriveOverallCheckStatus(checkDetails),
    checkDetails,
    reviewStatus: deriveOverallReviewStatus(reviewers),
    reviewers,
    hasConflicts: false,
    mergeable: null,
    mergeableState: null,
    commentCount: 0,
    updatedAt: str(src.updated_at) ?? str(fb?.updated_at) ?? '',
  };
}

export function toPullRequestListItem(
  raw: unknown,
): GitHubPullRequestListItem | null {
  const o = rec(raw);
  const number = posInt(o?.number);
  const html_url = str(o?.html_url);
  const title = str(o?.title);
  const created_at = str(o?.created_at);
  const updated_at = str(o?.updated_at);
  const sha = str(rec(o?.head)?.sha);
  const ref = str(rec(o?.base)?.ref);
  if (!number || !html_url || !created_at || !updated_at) return null;
  if (title === null || sha === null || ref === null) return null;
  const state = str(o?.state);
  return {
    number,
    html_url,
    title,
    created_at,
    merged_at: str(o?.merged_at),
    draft: bool(o?.draft),
    ...(state !== null ? { state } : {}),
    base: { ref },
    head: { sha },
    updated_at,
  };
}

export function mapActor(raw: unknown): GitHubActorSnapshot | null {
  const user = rec(raw);
  const login = str(user?.login);
  return login
    ? {
        login,
        id: num(user?.id),
        nodeId: str(user?.node_id),
        htmlUrl: str(user?.html_url),
        apiUrl: str(user?.url),
      }
    : null;
}

export const mapPrLabels = (raw: unknown): PrLabel[] =>
  recs(raw)
    .map((l) => ({
      name: str(l.name) ?? '',
      color: str(l.color) ?? '',
      description: str(l.description),
    }))
    .filter((l) => l.name.length > 0);
export const getPrState = (pr: PrStateInput): PrState =>
  str(pr.merged_at)
    ? 'merged'
    : pr.state === 'closed'
      ? 'closed'
      : pr.draft === true
        ? 'draft'
        : 'open';
export const hasMergeConflicts = (pr: ConflictInput): boolean =>
  pr.mergeable === false || pr.mergeable_state === 'dirty';
export const buildMergeConflictSnapshot = (
  pr: ConflictInput,
): GitHubMergeConflictSnapshot => ({
  hasConflicts: hasMergeConflicts(pr),
  mergeable: bool(pr.mergeable),
  mergeableState: str(pr.mergeable_state),
});

export function buildPrStatus(
  args: StatusBase & { pr: RawRec; fallback: ListFallback },
): PrStatusData {
  const { pr } = args;
  const fb = rec(args.fallback);
  const body = str(pr.body);
  const labels = mapPrLabels(pr.labels);
  const mergedAt = str(pr.merged_at);
  const additions = num(pr.additions);
  const deletions = num(pr.deletions);
  const changedFiles = num(pr.changed_files);
  return {
    ...buildBaseStatus(pr, fb, args),
    ...(body ? { body: body.slice(0, PR_BODY_MAX_LENGTH) } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...buildMergeConflictSnapshot(pr),
    commentCount: sumCounts(pr.comments, pr.review_comments),
    openedAt: str(pr.created_at) ?? str(fb?.created_at) ?? '',
    ...(mergedAt ? { mergedAt } : {}),
    ...(additions !== null ? { additions } : {}),
    ...(deletions !== null ? { deletions } : {}),
    ...(changedFiles !== null ? { changedFiles } : {}),
  };
}

export const buildFallbackPrStatus = (
  args: StatusBase & { pr: ListFallback },
): PrStatusData => buildBaseStatus(rec(args.pr) ?? {}, null, args);

export const mapCommentBase = (
  c: RawRec,
  id: number,
): GitHubIssueCommentSnapshot => ({
  id,
  nodeId: str(c.node_id),
  htmlUrl: str(c.html_url),
  apiUrl: str(c.url),
  author: mapActor(c.user),
  authorAssociation: str(c.author_association),
  body: str(c.body) ?? '',
  createdAt: str(c.created_at) ?? '',
  updatedAt: str(c.updated_at) ?? '',
});

export function buildPersistedPrSnapshot(args: {
  remote: GitHubRepositoryRef;
  branchName: string;
  pr: ListFallback;
  prDetails: RawRec;
  filteredChecks: readonly unknown[];
  issueComments: SnapshotCollection;
  reviews: SnapshotCollection;
  reviewComments: SnapshotCollection;
  capturedAt?: string;
}): PersistedPrSnapshotFileV1 {
  const { remote, branchName, prDetails } = args;
  const fb = rec(args.pr);
  const dHead = rec(prDetails.head);
  const dBase = rec(prDetails.base);
  const headSha = str(dHead?.sha) ?? str(rec(fb?.head)?.sha) ?? '';
  const ic = mapById(args.issueComments.items, mapCommentBase);
  const rv = mapById(
    args.reviews.items,
    (r, id): GitHubReviewSnapshot => ({
      id,
      nodeId: str(r.node_id),
      htmlUrl: str(r.html_url),
      apiUrl: null,
      author: mapActor(r.user),
      state: str(r.state) ?? '',
      body: str(r.body) ?? '',
      commitId: str(r.commit_id),
      submittedAt: str(r.submitted_at),
    }),
  );
  const rc = mapById(
    args.reviewComments.items,
    (c, id): GitHubReviewCommentSnapshot => ({
      ...mapCommentBase(c, id),
      pullRequestReviewId: num(c.pull_request_review_id),
      inReplyToId: num(c.in_reply_to_id),
      path: str(c.path) ?? '',
      commitId: str(c.commit_id),
      originalCommitId: str(c.original_commit_id),
      diffHunk: str(c.diff_hunk),
      line: num(c.line),
      originalLine: num(c.original_line),
      startLine: num(c.start_line),
      originalStartLine: num(c.original_start_line),
      side: str(c.side),
      startSide: str(c.start_side),
    }),
  );
  const checks = recs(args.filteredChecks)
    .map(toCheckRunRecord)
    .filter((c): c is GitHubCheckRunRecord => c !== null)
    .map((c) => mapCheckRunToSnapshot(c.id === 0 ? { ...c, id: 0 } : c));
  return {
    version: 1,
    provider: 'github',
    capturedAt: args.capturedAt ?? new Date().toISOString(),
    includesComments: args.issueComments.isComplete && !ic.rejected,
    includesReviews: args.reviews.isComplete && !rv.rejected,
    includesReviewComments: args.reviewComments.isComplete && !rc.rejected,
    repository: {
      owner: remote.owner,
      name: remote.repo,
      fullName: `${remote.owner}/${remote.repo}`,
    },
    branch: {
      currentName: branchName,
      headRefName: str(dHead?.ref) ?? branchName,
      baseRefName: str(dBase?.ref) ?? '',
      headSha,
      baseSha: str(dBase?.sha),
    },
    pr: {
      id: num(prDetails.id) ?? 0,
      number: num(prDetails.number) ?? num(fb?.number) ?? 0,
      nodeId: str(prDetails.node_id),
      htmlUrl: str(prDetails.html_url) ?? str(fb?.html_url) ?? '',
      apiUrl: str(prDetails.url),
      state: getPrState(prDetails),
      isDraft: bool(prDetails.draft) ?? false,
      title: str(prDetails.title) ?? str(fb?.title) ?? '',
      body: str(prDetails.body) ?? '',
      author: mapActor(prDetails.user),
      createdAt: str(prDetails.created_at) ?? str(fb?.created_at) ?? '',
      updatedAt: str(prDetails.updated_at) ?? str(fb?.updated_at) ?? '',
      mergedAt: str(prDetails.merged_at),
      closedAt: str(prDetails.closed_at),
      mergeCommitSha: str(prDetails.merge_commit_sha),
      mergedBy: mapActor(prDetails.merged_by),
      isCrossRepository:
        str(rec(dHead?.repo)?.full_name) !== str(rec(dBase?.repo)?.full_name),
      labels: mapById(
        prDetails.labels,
        (l, id): GitHubLabelSnapshot => ({
          id,
          nodeId: str(l.node_id),
          name: str(l.name) ?? '',
          color: str(l.color) ?? '',
          description: str(l.description),
        }),
      ).items,
      assignees: mapActors(prDetails.assignees),
      requestedReviewers: mapActors(prDetails.requested_reviewers),
    },
    issueComments: ic.items,
    reviews: rv.items,
    reviewComments: rc.items,
    checks: { headSha, items: checks },
    mergeConflicts: buildMergeConflictSnapshot(prDetails),
  };
}
