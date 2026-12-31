import { createHash } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import type {
  PullRequestCheckStatus,
  PullRequestReviewStatus,
  PullRequestState,
} from '../../../generated/client';

const TASK_TITLE_MAX_CHARS = 80;
const DETAIL_SEPARATOR = ' · ';

export interface PushCopy {
  title: string;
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

const ENTRY_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function taskTitle(input: {
  projectName: string;
  worktreeSummary: string | null;
  branchName: string;
}): string {
  const summary = taskTitleFromSummary(input.worktreeSummary);
  if (summary !== null) return summary;
  const branch = input.branchName.trim();
  return branch.length === 0 || ENTRY_ID_PATTERN.test(branch)
    ? input.projectName
    : `${input.projectName} · ${branch}`;
}

export function runPushCopy(input: {
  heading: string;
  projectName: string;
  worktreeSummary: string | null;
  branchName: string;
  facts?: readonly (string | null | undefined)[];
  detail?: string | null;
}): PushCopy {
  const title = taskTitle(input);
  const status = [input.heading, ...(input.facts ?? [])]
    .filter((part): part is string => Boolean(part))
    .join(DETAIL_SEPARATOR);
  const detail = input.detail?.trim();
  return detail
    ? { title, subtitle: status, body: detail }
    : { title, body: status };
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

export function pushGrouping(
  clientWorktreeId: string,
  clientChatId: string,
  perChat: boolean,
): { threadId: string; collapseKey: string } {
  return {
    threadId: `worktree-${shortHash(clientWorktreeId)}`,
    collapseKey: perChat
      ? `chat-${shortHash(`${clientWorktreeId}\u0000${clientChatId}`)}`
      : `task-${shortHash(clientWorktreeId)}`,
  };
}
