import type {
  CheckStatus,
  GitHubCheckSnapshot,
  PersistedPrSnapshotFileV1,
} from '@canopy/protocol/github-pr-state';
import type { PullRequestActivityRow } from '@canopy/protocol/pull-requests';
import type {
  RemoteControlPrMergeQueuePhase,
  RemoteControlPullRequestCheckExecutionState,
} from '@canopy/protocol/remote-control/shell';
import { isRecord } from '../type-guards';
import type { GitHubRepositoryRef } from './request-handle';

export const PR_BODY_MAX_LENGTH = 240;

const INTERNAL_CHECK_PATTERN =
  /^(?:code[\s_-]?scanning|codeql|copilot|dependabot$|dependency[\s_-]?review|secret[\s_-]?scanning|lgtm|github[\s_-]?advanced[\s_-]?security|analyze|automerge|cleanup[\s_-]?artifacts?|upload[\s_-]?results?|agent$|prepare$)/i;

export type PrState = PersistedPrSnapshotFileV1['pr']['state'];
export type CheckExecutionState = RemoteControlPullRequestCheckExecutionState;
export type ReviewStatus =
  | 'approved'
  | 'changes_requested'
  | 'pending'
  | 'none';

export interface CheckDetail {
  name: string;
  status: CheckStatus;
  executionState?: CheckExecutionState;
  detailsUrl: string | null;
}

export interface ReviewerInfo {
  login: string;
  state: 'approved' | 'changes_requested' | 'pending';
}

export interface PrLabel {
  name: string;
  color: string;
  description: string | null;
}

export interface PrMergeQueueStatus {
  required?: boolean;
  inQueue?: boolean;
  position?: number | null;
  phase?: RemoteControlPrMergeQueuePhase;
  estimatedSecondsToMerge?: number;
  observedAt?: string;
}

export interface PrStatusData {
  prNumber: number;
  prUrl: string;
  headSha?: string;
  state: PrState;
  title: string;
  body?: string;
  checkStatus: CheckStatus;
  checkDetails: CheckDetail[];
  reviewStatus: ReviewStatus;
  reviewers: ReviewerInfo[];
  labels?: PrLabel[];
  hasConflicts: boolean;
  mergeable?: boolean | null;
  mergeableState?: string | null;
  commentCount: number;
  unresolvedReviewThreadCount?: number;
  mergeQueue?: PrMergeQueueStatus;
  updatedAt: string;
  openedAt?: string;
  mergedAt?: string;
  baseRefName?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  relatedPullRequests?: PullRequestActivityRow[];
}

export interface RepoPrTrackingData {
  status: PrStatusData | null;
  snapshot: PersistedPrSnapshotFileV1 | null;
  branchName: string;
  remote: GitHubRepositoryRef | null;
}

export interface GitHubPullRequestListItem {
  number: number;
  html_url: string;
  title: string;
  created_at: string;
  merged_at?: string | null;
  draft?: boolean | null;
  state?: string;
  base: { ref: string };
  head: { sha: string };
  updated_at: string;
}

export interface GitHubCheckRunRecord {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  details_url: string | null;
  html_url: string | null;
  started_at: string | null;
  completed_at: string | null;
  app: { slug?: string; name?: string } | null;
}

const FAIL_CONCLUSIONS: ReadonlySet<string> = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'startup_failure',
]);
const NEUTRAL_CONCLUSIONS: ReadonlySet<string> = new Set([
  'neutral',
  'skipped',
  'action_required',
  'stale',
]);
const EXEC_BY_STATUS: ReadonlyMap<string, CheckExecutionState> = new Map([
  ['queued', 'queued'],
  ['requested', 'queued'],
  ['waiting', 'queued'],
  ['pending', 'queued'],
  ['in_progress', 'running'],
]);
const EXEC_BY_CONCLUSION: ReadonlyMap<string, CheckExecutionState> = new Map([
  ['success', 'success'],
  ['failure', 'failure'],
  ['startup_failure', 'failure'],
  ['cancelled', 'cancelled'],
  ['timed_out', 'timed_out'],
  ['skipped', 'skipped'],
  ['action_required', 'action_required'],
  ['neutral', 'neutral'],
  ['stale', 'neutral'],
]);
const REVIEW_STATES: ReadonlyMap<string, ReviewerInfo['state']> = new Map([
  ['APPROVED', 'approved'],
  ['CHANGES_REQUESTED', 'changes_requested'],
  ['PENDING', 'pending'],
]);

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const rec = (v: unknown): Record<string, unknown> | null =>
  isRecord(v) ? v : null;
const appKey = (r: GitHubCheckRunRecord): string =>
  r.app?.slug ?? r.app?.name ?? '';

export const isInternalCheck = (name: string): boolean =>
  INTERNAL_CHECK_PATTERN.test(name);

export function toCheckRunRecord(
  v: Record<string, unknown>,
): GitHubCheckRunRecord | null {
  const id = num(v.id);
  const name = str(v.name);
  const status = str(v.status);
  if (id === null || name === null || status === null) return null;
  const app = rec(v.app);
  const slug = str(app?.slug);
  const appName = str(app?.name);
  return {
    id,
    name,
    status,
    conclusion: str(v.conclusion),
    details_url: str(v.details_url),
    html_url: str(v.html_url),
    started_at: str(v.started_at),
    completed_at: str(v.completed_at),
    app: app
      ? {
          ...(slug !== null ? { slug } : {}),
          ...(appName !== null ? { name: appName } : {}),
        }
      : null,
  };
}

export const mapCheckRunStatus = (
  status: string,
  conclusion: string | null,
): CheckStatus =>
  status !== 'completed' || conclusion === null
    ? 'pending'
    : conclusion === 'success'
      ? 'passing'
      : FAIL_CONCLUSIONS.has(conclusion)
        ? 'failing'
        : NEUTRAL_CONCLUSIONS.has(conclusion)
          ? 'neutral'
          : 'pending';

export const mapCheckRunExecutionState = (
  status: string,
  conclusion: string | null,
): CheckExecutionState | undefined =>
  status === 'completed'
    ? conclusion !== null
      ? EXEC_BY_CONCLUSION.get(conclusion)
      : undefined
    : EXEC_BY_STATUS.get(status);

export function dedupeCheckRuns(
  runs: readonly GitHubCheckRunRecord[],
): GitHubCheckRunRecord[] {
  const latest = new Map<string, GitHubCheckRunRecord>();
  for (const run of [...runs].sort((a, b) => b.id - a.id)) {
    const id = `${appKey(run)}\0${run.name}`;
    if (!latest.has(id)) latest.set(id, run);
  }
  return Array.from(latest.values()).sort(
    (a, b) =>
      a.name.localeCompare(b.name) || appKey(a).localeCompare(appKey(b)),
  );
}

export function mapCheckRunToDetail(r: GitHubCheckRunRecord): CheckDetail {
  const executionState = mapCheckRunExecutionState(r.status, r.conclusion);
  return {
    name: r.name,
    status: mapCheckRunStatus(r.status, r.conclusion),
    ...(executionState === undefined ? {} : { executionState }),
    detailsUrl: r.details_url ?? r.html_url ?? null,
  };
}

export const mapCheckRunToSnapshot = (
  r: GitHubCheckRunRecord,
): GitHubCheckSnapshot => ({
  id: r.id,
  name: r.name,
  appSlug: r.app?.slug ?? null,
  appName: r.app?.name ?? null,
  status: mapCheckRunStatus(r.status, r.conclusion),
  rawStatus: r.status,
  conclusion: r.conclusion,
  detailsUrl: r.details_url ?? r.html_url ?? null,
  startedAt: r.started_at,
  completedAt: r.completed_at,
});

export const deriveOverallCheckStatus = (
  checks: readonly CheckDetail[],
): CheckStatus =>
  checks.length === 0
    ? 'none'
    : checks.some((c) => c.status === 'failing')
      ? 'failing'
      : checks.some((c) => c.status === 'pending')
        ? 'pending'
        : checks.every((c) => c.status === 'neutral')
          ? 'neutral'
          : 'passing';

export const mapReviewState = (state: string): ReviewerInfo['state'] | null =>
  REVIEW_STATES.get(state) ?? null;

export function reduceReviewers(
  reviews: readonly Record<string, unknown>[],
): ReviewerInfo[] {
  const byLogin = new Map<string, ReviewerInfo>();
  for (const review of reviews) {
    const login = str(rec(review.user)?.login);
    const rawState = str(review.state);
    if (!login || !rawState) continue;
    if (rawState === 'DISMISSED') byLogin.delete(login);
    else {
      const state = mapReviewState(rawState);
      if (state) byLogin.set(login, { login, state });
    }
  }
  return Array.from(byLogin.values()).sort((a, b) =>
    a.login.localeCompare(b.login),
  );
}

export const deriveOverallReviewStatus = (
  reviewers: readonly ReviewerInfo[],
): ReviewStatus =>
  reviewers.length === 0
    ? 'none'
    : reviewers.some((r) => r.state === 'changes_requested')
      ? 'changes_requested'
      : reviewers.every((r) => r.state === 'approved')
        ? 'approved'
        : 'pending';
