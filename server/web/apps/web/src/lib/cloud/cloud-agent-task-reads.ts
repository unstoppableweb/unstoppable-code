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

const SUMMARY_SESSION_BATCH = 100;
const CLOSED_TAB_LIMIT = 200;
const SUMMARY_PAGE_LIMIT = 20;
export const AGENT_TASK_TRANSCRIPT_PAGE_DEFAULT = 500;
export const AGENT_TASK_TRANSCRIPT_PAGE_MAX = 500;
const AGENT_TASK_CURSOR_EXPIRED = 'AGENT_TASK_CURSOR_EXPIRED';
const AGENT_TASK_CURSOR_INVALID = 'AGENT_TASK_CURSOR_INVALID';

export class CloudAgentTaskReadInputError extends Error {}

export interface CloudSubagentRoot {
  readonly chatId: string;
  readonly title: string | null;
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

interface RowOwner {
  readonly accountId: string;
  readonly ownerRoutingUser?: OwnedChat['ownerRoutingUser'];
}

interface LiveRow {
  readonly scope: Prisma.CloudChatWhereInput;
  readonly owner: RowOwner;
}

const ACTIVE = { archivedAt: null, expiresAt: null, purgedAt: null } as const;

function ownedChatRows(userId: number): Prisma.CloudChatWhereInput {
  return {
    purgedAt: null,
    expiresAt: null,
    provisioningState: 'READY',
    workspace: { ...ACTIVE, account: { userId } },
  };
}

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

export interface CloudAgentTaskReadTarget {
  readonly accountId: string;
  readonly sessionId: string;
  readonly agentTasks: boolean;
}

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
      readonly before: string | null;
    };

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
