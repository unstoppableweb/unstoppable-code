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

const ENTRY_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The task, for a push title: the worktree summary title, else the project and
 * branch. A Cowork entry with no title syncs its id as the branch, which names
 * nothing, so it shows the project alone.
 */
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

/**
 * Task / status / what happened. The title is the task (see `taskTitle`), so
 * every push in a stack names its own work. The
 * status line is the heading plus short facts such as the PR status. The body
 * is what happened: the agent's reply or question. With nothing to say there,
 * the status line becomes the body, so neither platform shows an empty line.
 */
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

/**
 * Opaque, bounded grouping keys. Pushes from one worktree share an iOS thread,
 * and finished work shows one notification per task: a newer completion for
 * the worktree replaces the older one (APNs collapse id, Android tag),
 * whichever chat sent it. Pushes that need a person (`perChat`: failures and
 * attention) collapse per chat instead, so a sibling chat finishing never
 * hides a failure or a question still waiting. APNs caps the collapse id at
 * 64 bytes, and client ids can be up to 128 characters, so both keys are
 * hashed.
 */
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
