import {
  type ChatSettings,
  chatSettingsSchema,
} from '@canopy/protocol/portable-tasks';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { loadOwnedConversation } from '@/lib/cloud/cloud-conversation-service';
import { listCloudChatInteractions } from '@/lib/cloud/cloud-chat-interactions';
import { readAgentTaskListPage } from '@/lib/cloud/agent-task-reads-wire';
import { parseCoreAgentTask, type CloudAgentTask } from '@/lib/cloud/core-wire';
import { cloudItemGroups } from '@/lib/cloud/cloud-item-group-service';
import { prisma } from '@/lib/prisma';
import { liveWorktreeRootChatId } from './live-root-chat';
import type { Prisma } from '../../../../../generated/client';
import type { ServerAuthorizedToolContext } from '../../types';
import type {
  HostChatSummary,
  HostTaskSummary,
  HostTaskQueueItem,
} from '../../host-wire/task-chat';
import { cloudSafeName } from './common';
import {
  resolveCloudTaskChat,
  type CloudTaskResolution,
} from './task-identities';
import { projectCloudChat, projectCloudQueue } from './task-projection';
import { managedTaskActivity } from './task-rollup';
import { readCloudTaskCreationOrigin } from './turn-provenance';

export type TaskTarget = Extract<CloudTaskResolution, { ok: true }>;

/** A managed task's setup state, from its row alone. */
export function managedTaskSetup(
  target: TaskTarget,
): 'pending' | 'ready' | 'failed' | null {
  const task = target.task;
  if (task.kind === 'work_entry') return null;
  if (task.row.state === 'FAILED') return 'failed';
  return task.row.state === 'CREATING' ? 'pending' : 'ready';
}

export function taskChatMembership(
  target: TaskTarget,
): Prisma.CloudChatWhereInput {
  return target.task.kind === 'worktree'
    ? { workspaceId: target.workspace.id, cloudWorktreeId: target.task.row.id }
    : {
        workspaceId: target.workspace.id,
        OR: [
          {
            externalId: target.task.row.ownerChat.externalId,
            taskChatExternalId: null,
          },
          { taskChatExternalId: target.task.row.ownerChat.externalId },
        ],
      };
}

async function backgroundTasks(
  accountId: string,
  sessionId: string,
): Promise<CloudAgentTask[] | undefined> {
  const tasks: CloudAgentTask[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = readAgentTaskListPage(
      await getCoreFacade().listAgentSessionTasks(accountId, sessionId, {
        status: 'live',
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      }),
    );
    if (!page.supported) return undefined;
    for (const candidate of page.tasks) {
      const parsed = parseCoreAgentTask(candidate);
      if (parsed.ok) tasks.push(parsed.value);
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor !== undefined) {
      if (seen.has(cursor) || seen.size >= 20)
        throw new Error('The background activity listing is incomplete.');
      seen.add(cursor);
    }
  } while (cursor !== undefined);
  return tasks;
}

export async function readManagedChat(
  context: ServerAuthorizedToolContext,
  target: TaskTarget,
  chatId: string,
): Promise<{ chat: HostChatSummary; queue: HostTaskQueueItem[] }> {
  const access = await resolveCloudTaskChat(
    context,
    { taskId: target.task.taskId, chatId },
    { mode: 'read', includeArchived: true },
  );
  if (!access.ok) throw new Error('This chat could not be read.');
  const db = context.db ?? prisma;
  const row = await db.cloudChat.findUnique({
    where: { externalId: chatId },
    select: {
      title: true,
      archivedAt: true,
      modelDefinitionId: true,
      modelSelectionMode: true,
      fastMode: true,
      thinkingLevel: true,
    },
  });
  const owner = await db.user.findUnique({
    where: { id: access.chat.userId },
    select: { externalId: true },
  });
  if (row === null || owner === null)
    throw new Error('This chat could not be read.');
  const coreSession = await getCoreFacade().getAgentSession(
    access.chat.accountId,
    access.chat.coreAgentSessionId,
  );
  if (coreSession.id !== access.chat.coreAgentSessionId)
    throw new Error('The chat session could not be read.');
  const snapshot =
    coreSession.protocolVersion === 2
      ? await loadOwnedConversation(access.chat)
      : null;
  if (snapshot !== null && '@type' in snapshot)
    throw new Error('The chat conversation could not be read.');
  const [interactions, background, watcherCount, origins] = await Promise.all([
    listCloudChatInteractions(access.chat),
    backgroundTasks(access.chat.accountId, access.chat.coreAgentSessionId),
    db.cloudAgentWatcher.count({
      where: { destinationChatExternalId: chatId, status: 'ACTIVE' },
    }),
    readCloudTaskCreationOrigin([chatId], context),
  ]);
  const thinking = chatSettingsSchema.safeParse({
    thinkingLevel: row.thinkingLevel ?? undefined,
  });
  const settings: ChatSettings = {
    ...(thinking.success ? thinking.data : {}),
    planMode: false,
    ...(row.modelSelectionMode === 'AUTO'
      ? { auto: true }
      : row.modelDefinitionId === null
        ? {}
        : { model: row.modelDefinitionId }),
    ...(row.fastMode === null
      ? {}
      : { speed: row.fastMode ? 'fast' : 'standard' }),
  };
  const chat = projectCloudChat({
    chat: {
      chatId,
      taskId: target.task.taskId,
      ownerUserId: owner.externalId,
      title: row.title,
      origin: origins.get(chatId),
      settings,
      archived: row.archivedAt !== null,
    },
    coreSession,
    conversationSnapshot: snapshot,
    interactions,
    backgroundTasks: background,
    watcherCount,
    observedAt: new Date().toISOString(),
  });
  return {
    chat,
    queue: projectCloudQueue({
      chatId,
      connectionId: context.connection.externalId,
      conversationSnapshot: snapshot,
      rawCoreSession: coreSession,
    }),
  };
}

export async function readManagedTask(
  context: ServerAuthorizedToolContext,
  target: TaskTarget,
): Promise<{ task: HostTaskSummary; chats: HostChatSummary[] }> {
  const db = context.db ?? prisma;
  const rows = await db.cloudChat.findMany({
    where: {
      ...taskChatMembership(target),
      purgedAt: null,
      provisioningState: 'READY',
      delegationClaimedAt: null,
    },
    select: { externalId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const chats: HostChatSummary[] = [];
  for (let offset = 0; offset < rows.length; offset += 8) {
    const batch = await Promise.all(
      rows
        .slice(offset, offset + 8)
        .map((row) => readManagedChat(context, target, row.externalId)),
    );
    chats.push(...batch.map((item) => item.chat));
  }
  const task = target.task;
  const ownerRow = task.kind === 'worktree' ? task.row : task.row.ownerChat;
  const setup = managedTaskSetup(target);
  const groupState = await cloudItemGroups(
    context.user.id,
    target.workspace.externalId,
  );
  // Groups hold a worktree by its live root chat, as the sidebar does.
  const memberId =
    task.kind === 'worktree'
      ? ((await liveWorktreeRootChatId(db, task.row.id)) ??
        task.row.rootChatExternalId)
      : task.row.ownerChat.externalId;
  const group = groupState.groups.find((item) =>
    item.memberIds.includes(memberId),
  );
  const taskChats = chats;
  const activity = managedTaskActivity(
    taskChats.map((chat) => chat.activity),
    setup,
  );
  const repositories =
    task.kind === 'worktree'
      ? await db.cloudWorktreeRepository.findMany({
          where: { cloudWorktreeId: task.row.id },
          select: { branchName: true, baseBranch: true },
        })
      : [];
  const first = repositories[0];
  const branches =
    first === undefined
      ? {}
      : {
          ...(repositories.every((row) => row.branchName === first.branchName)
            ? { branch: first.branchName }
            : {}),
          ...(repositories.every((row) => row.baseBranch === first.baseBranch)
            ? { baseBranch: first.baseBranch }
            : {}),
        };
  return {
    chats,
    task: {
      host: 'linux-managed',
      taskId: task.taskId,
      projectId: target.workspace.externalId,
      organizationId: target.organization?.externalId ?? null,
      kind: task.kind,
      title: cloudSafeName(
        task.kind === 'worktree'
          ? (task.row.label ?? '')
          : (task.row.ownerChat.title ?? ''),
        'Untitled task',
        256,
      ),
      ...branches,
      group:
        group === undefined ? null : { name: group.name, color: group.color },
      hidden: task.kind === 'worktree' && task.row.hidden,
      setup,
      lifecycle:
        ownerRow.archivedAt === null
          ? 'active'
          : ownerRow.expiresAt === null
            ? 'archived'
            : 'deleted',
      activity,
      chats: {
        total: taskChats.length,
        active: taskChats.filter((chat) => chat.activity.status === 'active')
          .length,
        blocked: taskChats.filter((chat) => chat.activity.status === 'blocked')
          .length,
      },
      createdAt: ownerRow.createdAt.toISOString(),
      lastActivityAt:
        task.kind === 'worktree'
          ? (task.row.lastActivityAt?.toISOString() ?? null)
          : null,
      links: { taskUrl: null },
      source: 'live',
      observedAt: new Date().toISOString(),
    },
  };
}
