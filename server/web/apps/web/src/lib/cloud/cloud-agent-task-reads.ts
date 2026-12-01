/**
 * Scoped Core task reads behind the cloud Subagents panel (CAN-5206): root
 * chats with their task counts, a chat's task list and a task's older
 * transcript pages. Reads only; Stop lives with the task commands.
 *
 * A closed cloud tab is an archived (not deleted) chat row on a row that
 * still exists, and its Core session keeps running, so a closed tab with live
 * work is still a Subagents root (REG-3065 decision D3). Only its owner may
 * read its tasks.
 */
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import {
  CoreApiError,
  getCoreFacade,
  type CoreAgentTaskListQuery,
} from '@/lib/agentic-core/core-facade';
import { resolveCloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import {
  CLOUD_OWNER_ACCOUNT_INCLUDE,
  cloudOwnerIdentity,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { isCloudAgentTasksEnabledForChat } from '@/lib/feature-flags/cloud-agent-tasks';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import { isUuid } from '@/lib/uuid';
import {
  decodeAgentTaskTranscriptBefore,
  encodeAgentTaskTranscriptBefore,
  readAgentTaskListPage,
  readAgentTaskSummaryPage,
  readAgentTaskTranscriptPage,
  type AgentTaskSessionCounts,
} from './agent-task-reads-wire';

/** Core accepts at most this many session ids per summaries request. */
const SUMMARY_SESSION_BATCH = 100;
/** Bounds the closed tabs a worktree's root list considers, newest first. */
const CLOSED_TAB_LIMIT = 200;
/** Bounds the Core pages one summaries batch may walk. */
const SUMMARY_PAGE_LIMIT = 20;
export const AGENT_TASK_TRANSCRIPT_PAGE_DEFAULT = 500;
export const AGENT_TASK_TRANSCRIPT_PAGE_MAX = 500;
const AGENT_TASK_CURSOR_EXPIRED = 'AGENT_TASK_CURSOR_EXPIRED';
const AGENT_TASK_CURSOR_INVALID = 'AGENT_TASK_CURSOR_INVALID';

/** A request the route answers with 400. */
export class CloudAgentTaskReadInputError extends Error {}

export interface CloudSubagentRoot {
  readonly chatId: string;
  readonly title: string | null;
  /** The chat's tab is closed; it is listed only while work is live. */
  readonly closed: boolean;
  readonly subagentTotal: number;
  readonly subagentLive: number;
  readonly backgroundLive: number;
  readonly lastActivityAt: string | null;
}

export type CloudSubagentRootsResult =
  | { readonly available: false }
  | { readonly available: true; readonly roots: readonly CloudSubagentRoot[] };

interface WorktreeChatRow {
  readonly externalId: string;
  readonly title: string | null;
  readonly coreAgentSessionId: string;
  readonly archivedAt: Date | null;
}

/** Whose flag and Core account govern a row's reads. */
interface RowOwner {
  readonly accountId: string;
  readonly ownerRoutingUser?: OwnedChat['ownerRoutingUser'];
}

interface LiveRow {
  /** Chats of the row, before the open/closed split. */
  readonly scope: Prisma.CloudChatWhereInput;
  readonly owner: RowOwner;
}

/** Not archived, deleted or purged: the `active` lifecycle state. */
const ACTIVE = { archivedAt: null, expiresAt: null, purgedAt: null } as const;

/**
 * A chat of one of the user's active projects that is open or closed, but
 * never deleted (retained with an expiry) or purged, and finished
 * provisioning. Deleted chats are not closed tabs: their transcripts stay out
 * of every read here.
 */
function ownedChatRows(userId: number): Prisma.CloudChatWhereInput {
  return {
    purgedAt: null,
    expiresAt: null,
    provisioningState: 'READY',
    workspace: { ...ACTIVE, account: { userId } },
  };
}

/**
 * One sidebar row the user owns, while it exists: a repository worktree
 * while it and its project are active, open tabs or not (closing the last
 * tab leaves the worktree and its Core work running); a Cowork row (a task
 * chat's id) while its task owner's tab is open, since closing it ends the
 * row. Archived, deleted and purged rows have none.
 */
async function liveRow(
  userId: number,
  rowExternalId: string,
): Promise<LiveRow | null> {
  const worktree = await prisma.cloudWorktree.findUnique({
    where: { externalId: rowExternalId },
    select: {
      id: true,
      cloudWorkspaceId: true,
      archivedAt: true,
      expiresAt: true,
      purgedAt: true,
      cloudWorkspace: {
        select: {
          archivedAt: true,
          expiresAt: true,
          purgedAt: true,
          account: { include: CLOUD_OWNER_ACCOUNT_INCLUDE },
        },
      },
    },
  });
  if (worktree !== null) {
    const project = worktree.cloudWorkspace;
    if (
      worktree.archivedAt !== null ||
      worktree.expiresAt !== null ||
      worktree.purgedAt !== null ||
      project.archivedAt !== null ||
      project.expiresAt !== null ||
      project.purgedAt !== null ||
      project.account.userId !== userId
    )
      return null;
    return {
      // Chats of this worktree in its own project, as getOwnedChat requires.
      scope: {
        cloudWorktreeId: worktree.id,
        workspaceId: worktree.cloudWorkspaceId,
      },
      owner: cloudOwnerIdentity(project.account),
    };
  }
  const taskOwner = await prisma.cloudChat.findFirst({
    where: {
      ...ownedChatRows(userId),
      externalId: rowExternalId,
      cloudWorktreeId: null,
      taskChatExternalId: null,
      archivedAt: null,
    },
    select: {
      workspaceId: true,
      workspace: {
        select: { account: { include: CLOUD_OWNER_ACCOUNT_INCLUDE } },
      },
    },
  });
  if (taskOwner === null) return null;
  return {
    scope: {
      workspaceId: taskOwner.workspaceId,
      cloudWorktreeId: null,
      OR: [
        { externalId: rowExternalId },
        { taskChatExternalId: rowExternalId },
      ],
    },
    owner: cloudOwnerIdentity(taskOwner.workspace.account),
  };
}

/** A live row's open tabs and its newest closed tabs. */
async function rowChats(
  userId: number,
  row: LiveRow,
): Promise<readonly WorktreeChatRow[]> {
  const select = {
    externalId: true,
    title: true,
    coreAgentSessionId: true,
    archivedAt: true,
  } as const;
  const where = { ...ownedChatRows(userId), ...row.scope };
  const [open, closed] = await Promise.all([
    prisma.cloudChat.findMany({
      where: { ...where, archivedAt: null },
      select,
      orderBy: { id: 'asc' },
    }),
    prisma.cloudChat.findMany({
      where: { ...where, archivedAt: { not: null } },
      select,
      orderBy: { archivedAt: 'desc' },
      take: CLOSED_TAB_LIMIT,
    }),
  ]);
  return [...open, ...closed];
}

async function sessionCounts(
  accountId: string,
  sessionIds: readonly string[],
): Promise<ReadonlyMap<string, AgentTaskSessionCounts> | null> {
  const core = getCoreFacade();
  const counts = new Map<string, AgentTaskSessionCounts>();
  for (
    let start = 0;
    start < sessionIds.length;
    start += SUMMARY_SESSION_BATCH
  ) {
    const batch = sessionIds.slice(start, start + SUMMARY_SESSION_BATCH);
    let cursor: string | undefined;
    let restarted = false;
    for (let page = 0; page < SUMMARY_PAGE_LIMIT; page += 1) {
      let body: unknown;
      try {
        body = await core.listAgentTaskSummaries(accountId, {
          agentSessionIds: batch,
          ...(cursor === undefined ? {} : { cursor }),
          limit: SUMMARY_SESSION_BATCH,
        });
      } catch (error) {
        if (
          error instanceof CoreApiError &&
          error.status === 409 &&
          error.code === AGENT_TASK_CURSOR_EXPIRED &&
          !restarted
        ) {
          // The frozen order expired between pages: read the batch again.
          restarted = true;
          cursor = undefined;
          continue;
        }
        if (error instanceof CoreApiError && error.status === 400) return null;
        throw error;
      }
      const read = readAgentTaskSummaryPage(body);
      if (!read.supported) return null;
      for (const item of read.items) counts.set(item.agentSessionId, item);
      if (read.nextCursor === null) break;
      cursor = read.nextCursor;
    }
  }
  return counts;
}

/**
 * The Subagents roots of one sidebar row: every open tab with its task
 * counts, plus each closed tab with live subagents or live background work.
 * `available: false` when agent tasks are off for the owner or Core cannot
 * read scoped summaries; the web then lists open tabs as before.
 */
export async function loadWorktreeSubagentRoots(
  userId: number,
  worktreeExternalId: string,
): Promise<CloudSubagentRootsResult | null> {
  if (!isUuid(worktreeExternalId)) return null;
  const row = await liveRow(userId, worktreeExternalId.toLowerCase());
  if (row === null) return null;
  if (!(await isCloudAgentTasksEnabledForChat(row.owner)))
    return { available: false };
  const chats = await rowChats(userId, row);
  const sessionIds = [
    ...new Set(chats.map((chat) => chat.coreAgentSessionId.toLowerCase())),
  ];
  const counts = await sessionCounts(row.owner.accountId, sessionIds);
  if (counts === null) return { available: false };
  const roots: CloudSubagentRoot[] = [];
  for (const chat of chats) {
    const count = counts.get(chat.coreAgentSessionId.toLowerCase());
    const closed = chat.archivedAt !== null;
    if (
      closed &&
      (count === undefined ||
        (count.subagentLive === 0 && count.backgroundLive === 0))
    )
      continue;
    roots.push({
      chatId: chat.externalId,
      title: chat.title,
      closed,
      subagentTotal: count?.subagentTotal ?? 0,
      subagentLive: count?.subagentLive ?? 0,
      backgroundLive: count?.backgroundLive ?? 0,
      lastActivityAt: count?.lastActivityAt ?? null,
    });
  }
  return { available: true, roots };
}

/** The Core session one task read addresses, after access checks. */
export interface CloudAgentTaskReadTarget {
  readonly accountId: string;
  readonly sessionId: string;
  /** Agent tasks are on for the chat's owner. */
  readonly agentTasks: boolean;
}

/**
 * A chat the caller may read tasks of: an open chat it can VIEW (owner or
 * shared viewer, through the shared chat access rules), or one of its own
 * closed, not deleted, tabs on a row that still exists. Shared viewers never
 * reach closed tabs.
 */
export async function resolveAgentTaskReadTarget(
  user: Pick<CurrentAccountUser, 'id' | 'isAnonymous'>,
  chatExternalId: string,
): Promise<CloudAgentTaskReadTarget | null> {
  if (!isUuid(chatExternalId)) return null;
  const access = await resolveCloudChatAccess(user, chatExternalId);
  if (access) {
    if (!access.actor.capabilities.includes('VIEW')) return null;
    return {
      accountId: access.chat.accountId,
      sessionId: access.chat.coreAgentSessionId,
      agentTasks: await isCloudAgentTasksEnabledForChat(access.chat),
    };
  }
  const closed = await prisma.cloudChat.findFirst({
    where: {
      ...ownedChatRows(user.id),
      externalId: chatExternalId.toLowerCase(),
      archivedAt: { not: null },
    },
    select: {
      coreAgentSessionId: true,
      taskChatExternalId: true,
      cloudWorktree: { select: { externalId: true } },
    },
  });
  const rowId =
    closed?.cloudWorktree?.externalId ?? closed?.taskChatExternalId ?? null;
  if (closed === null || rowId === null) return null;
  const row = await liveRow(user.id, rowId);
  if (row === null) return null;
  return {
    accountId: row.owner.accountId,
    sessionId: closed.coreAgentSessionId,
    agentTasks: await isCloudAgentTasksEnabledForChat(row.owner),
  };
}

export type CloudAgentTaskListResult =
  | { readonly available: false }
  | {
      readonly available: true;
      readonly tasks: readonly unknown[];
      readonly nextCursor: string | null;
      readonly snapshotId: string;
    };

function cursorError(error: unknown): never {
  if (
    error instanceof CoreApiError &&
    error.status === 400 &&
    error.code === AGENT_TASK_CURSOR_INVALID
  )
    throw new CloudAgentTaskReadInputError('invalid cursor');
  throw error;
}

/** One page of the chat session's tasks, as Core sent them. */
export async function listAgentTasksForChat(
  target: CloudAgentTaskReadTarget,
  query: CoreAgentTaskListQuery,
): Promise<CloudAgentTaskListResult> {
  if (!target.agentTasks) return { available: false };
  let body: unknown;
  try {
    body = await getCoreFacade().listAgentSessionTasks(
      target.accountId,
      target.sessionId,
      query,
    );
  } catch (error) {
    cursorError(error);
  }
  const page = readAgentTaskListPage(body);
  if (!page.supported) return { available: false };
  return {
    available: true,
    tasks: page.tasks,
    nextCursor: page.nextCursor,
    snapshotId: page.snapshotId,
  };
}

export type CloudAgentTaskTranscriptResult =
  | { readonly available: false }
  | {
      readonly available: true;
      readonly task: unknown;
      readonly messages: readonly unknown[];
      readonly events: readonly unknown[];
      /** Opaque cursor for the next older page; null at the start. */
      readonly before: string | null;
    };

/** One backward page of a task's transcript, newest first by page. */
export async function readAgentTaskTranscriptForChat(
  target: CloudAgentTaskReadTarget,
  taskId: string,
  input: { readonly before?: string; readonly limit: number },
): Promise<CloudAgentTaskTranscriptResult> {
  if (!target.agentTasks) return { available: false };
  const bounds =
    input.before === undefined
      ? undefined
      : decodeAgentTaskTranscriptBefore(input.before);
  if (bounds === null) throw new CloudAgentTaskReadInputError('invalid cursor');
  let body: unknown;
  try {
    body = await getCoreFacade().getAgentTaskTranscriptBackward(
      target.accountId,
      target.sessionId,
      taskId,
      { ...(bounds ?? {}), limit: input.limit },
    );
  } catch (error) {
    // A Core without backward paging rejects `direction` and the bounds.
    if (
      error instanceof CoreApiError &&
      error.status === 400 &&
      error.code !== 'AGENT_TASK_TRANSCRIPT_PARAMS_INVALID'
    )
      return { available: false };
    throw error;
  }
  const page = readAgentTaskTranscriptPage(body);
  if (!page.supported) return { available: false };
  return {
    available: true,
    task: page.task,
    messages: page.messages,
    events: page.events,
    before: encodeAgentTaskTranscriptBefore(
      page.nextMessageBefore,
      page.nextEventBefore,
    ),
  };
}
