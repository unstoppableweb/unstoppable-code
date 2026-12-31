import 'server-only';
import {
  CORE_CHAT_TASK_QUERY_DEFINITIONS,
  type CoreChatTask,
  type CoreChatTaskListParamsSchema,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import { isUuid } from '@/lib/uuid';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { defineWebCoreOperation } from '@/lib/web-core/operations';
import { page } from '@/lib/web-core/workspaces';

const log = loggerFor('web-core');

export interface TaskChatSession {
  readonly chatId: string;
  readonly coreAgentSessionId: string;
}

export interface TaskChatActivity {
  readonly running: ReadonlySet<string>;
  readonly unread: ReadonlySet<string>;
}

export interface WebCoreChatTaskReads {
  readonly listWorkspaces: (
    userId: number,
    workspaceId: string,
  ) => Promise<readonly CloudWorkspaceSummary[]>;
  readonly heads: (
    tasks: readonly string[],
  ) => Promise<
    ReadonlyMap<string, { readonly revision: number; readonly changedAt: Date }>
  >;
  readonly activity: (
    workspaceId: string,
    chats: readonly TaskChatSession[],
  ) => Promise<TaskChatActivity>;
}

export async function coreChatActivity(
  workspaceId: string,
  chats: readonly TaskChatSession[],
): Promise<TaskChatActivity> {
  const running = new Set<string>();
  const unread = new Set<string>();
  if (chats.length === 0) return { running, unread };
  const [{ prisma }, { getCoreFacade }] = await Promise.all([
    import('@/lib/prisma'),
    import('@/lib/agentic-core/core-facade'),
  ]);
  const workspace = await prisma.cloudWorkspace.findUnique({
    where: { externalId: workspaceId },
    select: { account: { select: { coreContextAccountId: true } } },
  });
  if (workspace === null) return { running, unread };
  await Promise.all(
    chats.map(async (chat) => {
      try {
        const session = await getCoreFacade().getAgentSession(
          workspace.account.coreContextAccountId,
          chat.coreAgentSessionId,
        );
        if (session.activeTurnId !== undefined) running.add(chat.chatId);
      } catch (error) {
        log.warn('cloud task status unavailable', {
          chatId: chat.chatId,
          error,
        });
        unread.add(chat.chatId);
      }
    }),
  );
  return { running, unread };
}

const DEFAULT_READS: WebCoreChatTaskReads = {
  listWorkspaces: async (userId, workspaceId) =>
    (await import('@/lib/cloud/cloud-service')).listWorkspaces(
      userId,
      workspaceId,
    ),
  heads: async (tasks) =>
    (await import('@/lib/web-core/chat-feed')).taskHeads(tasks),
  activity: coreChatActivity,
};

const raisesTurnEvents = (chat: {
  readonly protocolVersion?: 1 | 2;
}): boolean => chat.protocolVersion === 2;

export async function listWebCoreChatTasks(
  session: WebCoreSession,
  params: z.output<typeof CoreChatTaskListParamsSchema>,
  reads: WebCoreChatTaskReads = DEFAULT_READS,
): Promise<{
  items: CoreChatTask[];
  nextCursor: string | null;
  recheckWorktreeIds: string[];
  visibleWorktreeIds?: string[];
}> {
  const workspaceId = params.scope.workspaceId.toLowerCase();
  const asked =
    params.scope.worktreeIds &&
    new Set(params.scope.worktreeIds.map((each) => each.toLowerCase()));
  const none = {
    items: [],
    nextCursor: null,
    recheckWorktreeIds: [],
    ...(asked === undefined ? {} : { visibleWorktreeIds: [] }),
  };
  if (!isUuid(workspaceId)) return none;
  const workspace = (
    await reads.listWorkspaces(session.user.id, workspaceId)
  ).find((row) => row.externalId === workspaceId);
  if (!workspace) return none;
  const chatsOf = new Map<string, CloudWorkspaceSummary['chats'][number][]>();
  for (const chat of workspace.chats) {
    const task = chat.taskChatExternalId ?? chat.externalId;
    chatsOf.set(task, [...(chatsOf.get(task) ?? []), chat]);
  }
  const tasks = workspace.chats.filter(
    (chat) => chat.taskChatExternalId === null,
  );
  const roots =
    asked === undefined
      ? tasks
      : tasks.filter((task) => asked.has(task.externalId));
  const heads = await reads.heads(roots.map((root) => root.externalId));
  const rows = roots
    .map((root) => {
      const head = heads.get(root.externalId);
      const createdAtMs = Math.max(
        ...(chatsOf.get(root.externalId) ?? [root]).map(
          (chat) => chat.createdAtMs,
        ),
      );
      return {
        root,
        revision: head?.revision ?? 0,
        updatedAtMs: Math.max(createdAtMs, head?.changedAt.getTime() ?? 0),
      };
    })
    .sort(
      (left, right) =>
        right.updatedAtMs - left.updatedAtMs ||
        left.root.externalId.localeCompare(right.root.externalId),
    );
  const listed = page(
    'core.chat.task.list',
    params,
    rows,
    (row) => row.root.externalId,
  );
  const chatsOn = (row: (typeof rows)[number]) =>
    chatsOf.get(row.root.externalId) ?? [];
  const { running, unread } = await reads.activity(
    workspaceId,
    listed.items.flatMap((row) =>
      chatsOn(row).map((chat) => ({
        chatId: chat.externalId,
        coreAgentSessionId: chat.coreAgentSessionId,
      })),
    ),
  );
  return {
    items: listed.items.map((row) => ({
      workspaceId: workspace.externalId,
      worktreeId: row.root.externalId,
      title: row.root.title ?? '',
      state: chatsOn(row).some((chat) => running.has(chat.externalId))
        ? 'running'
        : 'idle',
      updatedAt: new Date(row.updatedAtMs).toISOString(),
      revision: row.revision,
    })),
    nextCursor: listed.nextCursor,
    recheckWorktreeIds: listed.items
      .filter((row) =>
        chatsOn(row).some(
          (chat) => !raisesTurnEvents(chat) || unread.has(chat.externalId),
        ),
      )
      .map((row) => row.root.externalId),
    ...(asked === undefined
      ? {}
      : { visibleWorktreeIds: tasks.map((task) => task.externalId) }),
  };
}

export const WEB_CORE_CHAT_TASK_OPERATIONS = {
  'core.chat.task.list': defineWebCoreOperation(
    'core.chat.task.list',
    CORE_CHAT_TASK_QUERY_DEFINITIONS['core.chat.task.list'],
    ({ session, params }) => listWebCoreChatTasks(session, params),
  ),
};
