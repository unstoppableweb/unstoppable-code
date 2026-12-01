import { createHash } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import type {
  PullRequestCheckStatus,
  PullRequestReviewStatus,
  PullRequestState,
} from '../../../generated/client';

/** Long enough for a summary title, short enough for one subtitle line. */
const TASK_TITLE_MAX_CHARS = 80;
const DETAIL_SEPARATOR = ' · ';

export interface PushCopy {
  title: string;
  /** iOS renders this as its own line; Android folds it into the body. */
  subtitle?: string;
  body: string;
}

export interface PullRequestStatusInput {
  prNumber: number;
  state: PullRequestState;
  checkStatus: PullRequestCheckStatus;
  reviewStatus: PullRequestReviewStatus;
  hasConflicts: boolean;
}

/**
 * The synced worktree summary is `title\ndescription\n- highlight…` (see
 * `mapWorktreeSummaryToText`); its first line names the task far better than
 * an auto-generated branch name. Already redacted and gated by the sender's
 * `summaries` sharing scope at ingest.
 */
export function taskTitleFromSummary(
  summary: string | null | undefined,
): string | null {
  const firstLine = summary
    ?.split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return null;
  }
  if (firstLine.length <= TASK_TITLE_MAX_CHARS) {
    return firstLine;
  }
  const clipped = firstLine.slice(0, TASK_TITLE_MAX_CHARS - 1);
  const wordEnd = clipped.lastIndexOf(' ');
  return `${(wordEnd > 0 ? clipped.slice(0, wordEnd) : clipped).trimEnd()}…`;
}

/** One status per PR, most actionable first. Closed PRs carry no signal. */
export function formatPullRequestStatus(
  pr: PullRequestStatusInput | null,
): string | null {
  if (pr === null || pr.state === 'CLOSED') {
    return null;
  }
  const label = `PR #${pr.prNumber}`;
  if (pr.state === 'MERGED') {
    return `${label} merged`;
  }
  if (pr.hasConflicts) {
    return `${label} has conflicts`;
  }
  if (pr.checkStatus === 'FAILING') {
    return `${label} checks failing`;
  }
  if (pr.reviewStatus === 'CHANGES_REQUESTED') {
    return `${label} needs changes`;
  }
  if (pr.checkStatus === 'PENDING') {
    return `${label} checks pending`;
  }
  if (pr.reviewStatus === 'APPROVED') {
    return `${label} approved`;
  }
  if (pr.checkStatus === 'PASSING') {
    return `${label} checks passing`;
  }
  return pr.state === 'DRAFT' ? `Draft ${label}` : `${label} open`;
}

/** Status of the worktree's most recently updated open, draft, or merged PR. */
export async function latestPullRequestStatus(
  worktreeId: number,
): Promise<string | null> {
  const pr = await prisma.worktreePullRequest.findFirst({
    where: { worktreeId, state: { not: 'CLOSED' } },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    select: {
      prNumber: true,
      state: true,
      checkStatus: true,
      reviewStatus: true,
      hasConflicts: true,
    },
  });
  return formatPullRequestStatus(pr);
}

/**
 * `<workspace> — <heading>` / task / details. The task is the worktree summary
 * title, else the branch. With no details the task moves into the body, so
 * neither platform renders an empty body line.
 */
export function runPushCopy(input: {
  workspaceName: string;
  heading: string;
  worktreeSummary: string | null;
  branchName: string;
  details: readonly (string | null | undefined)[];
}): PushCopy {
  const title = `${input.workspaceName} — ${input.heading}`;
  const task = taskTitleFromSummary(input.worktreeSummary) ?? input.branchName;
  const body = input.details
    .filter((detail): detail is string => Boolean(detail))
    .join(DETAIL_SEPARATOR);
  return body.length > 0
    ? { title, subtitle: task, body }
    : { title, body: task };
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/**
 * Opaque, bounded grouping keys. Pushes from one worktree share an iOS thread;
 * a newer push for the same chat replaces the older one (APNs collapse id,
 * Android tag). APNs caps the collapse id at 64 bytes, and client ids can be
 * up to 128 characters, so both keys are hashed.
 */
export function pushGrouping(
  clientWorktreeId: string,
  clientChatId: string,
): { threadId: string; collapseKey: string } {
  return {
    threadId: `worktree-${shortHash(clientWorktreeId)}`,
    collapseKey: `chat-${shortHash(`${clientWorktreeId}\u0000${clientChatId}`)}`,
  };
}
