import { readPullRequestActivity } from '@canopy/protocol/pull-requests';
import type {
  CheckDetail,
  PrStatusData,
  RepoPrStatus,
  ReviewerInfo,
  WorktreePrStatus,
} from '@canopy/desktop-shared/types';
import { REMOTE_CONTROL_PULL_REQUEST_CHECK_EXECUTION_STATES } from '@canopy/protocol/remote-control/shell';
import { count, isRecord, prose, text } from './activity-reads';

/*
 * A paired task's pull request status from that computer (CAN-7778),
 * untrusted: each push becomes a fresh record of its known fields, bounded,
 * or is dropped. This window opens its links, so a link crosses only as an
 * https URL without credentials: the pull request's own page, and checks on
 * that same host. Its merge queue stays on that computer (CAN-8996).
 */

type PrLabel = NonNullable<PrStatusData['labels']>[number];

const LIST_LIMIT = 100;

function oneOf<T extends string>(
  value: unknown,
  values: readonly T[],
): T | null {
  return values.find((candidate) => candidate === value) ?? null;
}

/** An https URL without credentials, on `host` when one is given. */
function safeUrl(value: unknown, host?: string): URL | null {
  if (typeof value !== 'string' || value.length > 2_048 || !URL.canParse(value))
    return null;
  const url = new URL(value);
  return url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    (host === undefined || url.host === host)
    ? url
    : null;
}

const PR_STATES = ['open', 'merged', 'closed', 'draft'] as const;
const CHECK_STATUSES = [
  'passing',
  'failing',
  'pending',
  'neutral',
  'none',
] as const;
const REVIEW_STATUSES = [
  'approved',
  'changes_requested',
  'pending',
  'none',
] as const;
const REVIEWER_STATES = ['approved', 'changes_requested', 'pending'] as const;

function checkDetail(value: unknown, host: string): CheckDetail[] {
  if (!isRecord(value)) return [];
  const name = text(value.name);
  const status = oneOf(value.status, CHECK_STATUSES);
  if (name === null || status === null) return [];
  const executionState = oneOf(
    value.executionState,
    REMOTE_CONTROL_PULL_REQUEST_CHECK_EXECUTION_STATES,
  );
  return [
    {
      name,
      status,
      ...(executionState === null ? {} : { executionState }),
      detailsUrl: safeUrl(value.detailsUrl, host)?.href ?? null,
    },
  ];
}

function reviewer(value: unknown): ReviewerInfo[] {
  if (!isRecord(value)) return [];
  const login = text(value.login);
  const state = oneOf(value.state, REVIEWER_STATES);
  return login === null || state === null ? [] : [{ login, state }];
}

function label(value: unknown): PrLabel[] {
  if (!isRecord(value)) return [];
  const name = text(value.name);
  const color = text(value.color);
  if (name === null || color === null || !/^[0-9a-fA-F]{6}$/.test(color))
    return [];
  return [{ name, color, description: text(value.description) }];
}

const list = <T>(value: unknown, item: (entry: unknown) => T[]): T[] =>
  Array.isArray(value) ? value.slice(0, LIST_LIMIT).flatMap(item) : [];

/** One repository's pull request, or null when malformed. */
function prStatus(value: unknown): PrStatusData | null {
  if (!isRecord(value)) return null;
  const prNumber = count(value.prNumber);
  const prUrl = safeUrl(value.prUrl);
  const state = oneOf(value.state, PR_STATES);
  const title = text(value.title);
  const checkStatus = oneOf(value.checkStatus, CHECK_STATUSES);
  const reviewStatus = oneOf(value.reviewStatus, REVIEW_STATUSES);
  const commentCount = count(value.commentCount);
  const updatedAt = text(value.updatedAt);
  if (
    prNumber === null ||
    prNumber === 0 ||
    prUrl === null ||
    !/\/pull\/\d+\/?$/.test(prUrl.pathname) ||
    state === null ||
    title === null ||
    checkStatus === null ||
    reviewStatus === null ||
    commentCount === null ||
    updatedAt === null ||
    typeof value.hasConflicts !== 'boolean'
  )
    return null;
  // A check row this computer can't read drops the whole push, so the
  // passing ratio never leaves out a failing or unknown check.
  if (value.checkDetails !== undefined && !Array.isArray(value.checkDetails))
    return null;
  const checks: unknown[] = Array.isArray(value.checkDetails)
    ? value.checkDetails.slice(0, LIST_LIMIT)
    : [];
  const checkDetails = checks.flatMap((entry) =>
    checkDetail(entry, 'github.com'),
  );
  if (checkDetails.length !== checks.length) return null;
  // Its link only to this pull request's github.com page, so another
  // computer can't label any site as one; elsewhere (GitHub Enterprise,
  // CAN-9106) the status shows without a link.
  const link =
    prUrl.host === 'github.com' &&
    new RegExp(`^/[^/]+/[^/]+/pull/${prNumber}/?$`).test(prUrl.pathname);
  const status: PrStatusData = {
    ...readPullRequestActivity(value, prNumber),
    prNumber,
    prUrl: link ? prUrl.href : '',
    state,
    title,
    checkStatus,
    checkDetails,
    reviewStatus,
    reviewers: list(value.reviewers, reviewer),
    labels: list(value.labels, label),
    hasConflicts: value.hasConflicts,
    commentCount,
    updatedAt,
  };
  for (const field of [
    'headSha',
    'openedAt',
    'mergedAt',
    'baseRefName',
  ] as const) {
    const fieldText = text(value[field]);
    if (fieldText !== null) status[field] = fieldText;
  }
  const body = prose(value.body);
  if (body !== null) status.body = body;
  for (const field of [
    'unresolvedReviewThreadCount',
    'changedFiles',
  ] as const) {
    const fieldCount = count(value[field]);
    if (fieldCount !== null) status[field] = fieldCount;
  }
  if (typeof value.mergeable === 'boolean' || value.mergeable === null)
    status.mergeable = value.mergeable;
  const mergeableState = text(value.mergeableState);
  if (mergeableState !== null || value.mergeableState === null)
    status.mergeableState = mergeableState;
  return status;
}

function repoStatus(value: unknown): RepoPrStatus[] {
  if (!isRecord(value)) return [];
  const repoId = text(value.repoId);
  const repoName = text(value.repoName);
  if (repoId === null || repoName === null) return [];
  return [
    {
      repoId,
      repoName,
      status: prStatus(value.status),
      ...(typeof value.prLookupAvailable === 'boolean'
        ? { prLookupAvailable: value.prLookupAvailable }
        : {}),
    },
  ];
}

/**
 * A task's pull request status from that computer: null for no status, or
 * undefined when malformed.
 */
export function pairedWorktreePrStatus(
  value: unknown,
): WorktreePrStatus | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !Array.isArray(value.repos)) return undefined;
  const lastCheckedAt = text(value.lastCheckedAt);
  if (lastCheckedAt === null) return undefined;
  // A repo this window can't read is malformed, never "no PR": the whole
  // push is dropped and the status shown stays. That computer always sends
  // `status`, null for no pull request.
  if (
    value.repos.some(
      (repo) =>
        !isRecord(repo) ||
        typeof repo.repoId !== 'string' ||
        typeof repo.repoName !== 'string' ||
        !('status' in repo) ||
        (repo.status !== null && prStatus(repo.status) === null),
    )
  )
    return undefined;
  return { repos: list(value.repos, repoStatus), lastCheckedAt };
}
