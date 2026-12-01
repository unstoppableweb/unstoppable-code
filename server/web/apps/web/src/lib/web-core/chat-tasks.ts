// ---------------------------------------------------------------------------
// `core.chat.task.list` over the cloud project listing (CAN-4185).
//
// A project's tasks are its root chats (`taskChatExternalId` null): a cowork
// project's, or a git project's worktree root chats (CAN-6106),
// read from the same listing `core.workspace.list` serves, so the two never
// disagree on visibility. A task's revision is its feed head, as
// `core.chat.snapshot.get` and `core.chat.events` report it; it is running
// while Core runs a turn for any of its chats. Newest change first, paged by
// the fingerprinted cursor `core.workspace.list` uses.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_CHAT_TASK_QUERY_DEFINITIONS,
  type CoreChatTask,
  type CoreChatTaskListParamsSchema,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import { loggerFor } from '@/lib/logger';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { defineWebCoreOperation } from '@/lib/web-core/operations';
import { page } from '@/lib/web-core/workspaces';

const log = loggerFor('web-core');

/** A chat of a task, as Core's liveness check reads it. */
export interface TaskChatSession {
  readonly chatId: string;
  readonly coreAgentSessionId: string;
}

/** The cloud reads this handler uses; injectable for tests. */
export interface WebCoreChatTaskReads {
  /** The caller's visible projects, as `core.workspace.list` reads them. */
  readonly listWorkspaces: (
    userId: number,
  ) => Promise<readonly CloudWorkspaceSummary[]>;
  /** Each task's feed revision and latest change; absent before its first. */
  readonly heads: (
    tasks: readonly string[],
  ) => Promise<
    ReadonlyMap<string, { readonly revision: number; readonly changedAt: Date }>
  >;
  /** The chats Core runs a turn for; one Core cannot read is not. */
  readonly running: (
    workspaceId: string,
    chats: readonly TaskChatSession[],
  ) => Promise<ReadonlySet<string>>;
}

/** The chats Core runs a turn for; one Core cannot read is not. */
export async function coreRunningChats(
  workspaceId: string,
  chats: readonly TaskChatSession[],
): Promise<ReadonlySet<string>> {
  if (chats.length === 0) return new Set();
  const [{ prisma }, { getCoreFacade }] = await Promise.all([
    import('@/lib/prisma'),
    import('@/lib/agentic-core/core-facade'),
  ]);
  const workspace = await prisma.cloudWorkspace.findUnique({
    where: { externalId: workspaceId },
    select: { account: { select: { coreContextAccountId: true } } },
  });
  if (workspace === null) return new Set();
  const live = await Promise.all(
    chats.map(async (chat) => {
      try {
        const session = await getCoreFacade().getAgentSession(
          workspace.account.coreContextAccountId,
          chat.coreAgentSessionId,
        );
        // Core names the turn it runs; its session status stays RUNNING for
        // minutes after the turn ends (CAN-6607).
        return session.activeTurnId === undefined ? [] : [chat.chatId];
      } catch (error) {
        // As core.chat.list's agent backend reads it: unknown is idle.
        log.warn('cloud task status unavailable', {
          chatId: chat.chatId,
          error,
        });
        return [];
      }
    }),
  );
  return new Set(live.flat());
}

const DEFAULT_READS: WebCoreChatTaskReads = {
  // Loaded lazily: the cloud services bring the persistence layer.
  listWorkspaces: async (userId) =>
    (await import('@/lib/cloud/cloud-service')).listWorkspaces(userId),
  heads: async (tasks) =>
    (await import('@/lib/web-core/chat-feed')).taskHeads(tasks),
  running: coreRunningChats,
};

export async function listWebCoreChatTasks(
  session: WebCoreSession,
  params: z.output<typeof CoreChatTaskListParamsSchema>,
  reads: WebCoreChatTaskReads = DEFAULT_READS,
): Promise<{ items: CoreChatTask[]; nextCursor: string | null }> {
  const workspaceId = params.scope.workspaceId.toLowerCase();
  const workspace = (await reads.listWorkspaces(session.user.id)).find(
    (row) => row.externalId === workspaceId,
  );
  // A foreign or unknown project lists nothing, as core.chat.list does.
  if (!workspace) return { items: [], nextCursor: null };
  const chatsOf = new Map<string, CloudWorkspaceSummary['chats'][number][]>();
  for (const chat of workspace.chats) {
    const task = chat.taskChatExternalId ?? chat.externalId;
    chatsOf.set(task, [...(chatsOf.get(task) ?? []), chat]);
  }
  const roots = workspace.chats.filter(
    (chat) => chat.taskChatExternalId === null,
  );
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
  const running = await reads.running(
    workspaceId,
    listed.items.flatMap((row) =>
      (chatsOf.get(row.root.externalId) ?? []).map((chat) => ({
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
      state: (chatsOf.get(row.root.externalId) ?? []).some((chat) =>
        running.has(chat.externalId),
      )
        ? 'running'
        : 'idle',
      updatedAt: new Date(row.updatedAtMs).toISOString(),
      revision: row.revision,
    })),
    nextCursor: listed.nextCursor,
  };
}

export const WEB_CORE_CHAT_TASK_OPERATIONS = {
  'core.chat.task.list': defineWebCoreOperation(
    'core.chat.task.list',
    CORE_CHAT_TASK_QUERY_DEFINITIONS['core.chat.task.list'],
    ({ session, params }) => listWebCoreChatTasks(session, params),
  ),
};
