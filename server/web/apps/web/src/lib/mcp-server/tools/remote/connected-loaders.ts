import type {
  ChatSummary,
  QueueItem,
  TaskSummary,
} from '@canopy/protocol/portable-tasks';
import { REMOTE_CONTROL_CAPABILITY_WORKTREE_CHAT_SUMMARIES_SCOPE } from '@canopy/protocol/remote-control/shell';
import { withRemoteControlAgentWatchers } from '@/lib/mcp-server/remotes/reads';
import type {
  AgentProject,
  AgentReadResult,
  AgentTask,
  AgentTaskEntity,
  LiveReadHandle,
  LiveReadInput,
  RemoteControlAgentReadService,
} from '@/lib/mcp-server/remotes/reads';
import type { ResolvedRemote } from '../../remotes/types';
import type { ServerAuthorizedToolContext } from '../../types';
import { mintRemoteEntityIds } from '../../remotes/entity-identities';
import { withinDeadline } from './direct-reads';
import {
  connectedChatBelongsToTask,
  projectConnectedChatSummary,
  projectConnectedQueue,
  projectConnectedTaskSummary,
} from './connected-summaries';
import {
  chatParentNamespace,
  chatScope,
  PROJECT_NAMESPACE,
  refreshRemote,
  remoteNotFound,
  remoteReadMetadata,
  resolveConnectedChatIdentity,
  resolveConnectedTaskIdentity,
  selectedRemoteProjectIds,
  snapshotProjects,
  snapshotTaskEntities,
  snapshotTasks,
  type ConnectedChatIdentity,
  type ConnectedTaskIdentity,
  type RemoteReadMetadata,
} from './projection';

export type LoadedConnectedTask = {
  identity: ConnectedTaskIdentity;
  local: AgentTaskEntity;
  project: AgentProject;
  task: TaskSummary;
  chats: ChatSummary[];
  localChats: AgentTask[];
  metadata: RemoteReadMetadata;
  handle: LiveReadHandle | null;
};
export type LoadedConnectedChat = {
  identity: ConnectedChatIdentity;
  taskIdentity: ConnectedTaskIdentity;
  local: AgentTask;
  project: AgentProject;
  task: TaskSummary;
  chat: ChatSummary;
  queue: QueueItem[];
  metadata: RemoteReadMetadata;
  handle: LiveReadHandle | null;
};

export function chatRefreshTarget(
  chat: ConnectedChatIdentity,
): Omit<
  LiveReadInput,
  'sessionId' | 'agentConnectionId' | 'deadline' | 'liveReadsPerMinute'
> {
  return {
    scope: chat.kind === 'standalone' ? 'standalone_chat' : 'chat',
    localWorkspaceId: chat.localWorkspaceId,
    localChatId: chat.localChatId,
    ...(chat.localWorktreeId === null
      ? {}
      : { localWorktreeId: chat.localWorktreeId }),
  };
}

async function selected(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  workspaceId: string,
): Promise<boolean> {
  const projects = selectedRemoteProjectIds(context, remote);
  if (projects === null) return true;
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: 'PROJECT',
    parentNamespace: PROJECT_NAMESPACE,
    localIds: [workspaceId],
  });
  const projectId = ids.get(workspaceId);
  return projectId !== undefined && projects.has(projectId);
}

export async function loadConnectedTask(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  service: RemoteControlAgentReadService,
  taskId: string,
  noCache: boolean,
  deadline = new Date(Date.now() + 25_000),
): Promise<AgentReadResult<LoadedConnectedTask>> {
  const identity = await resolveConnectedTaskIdentity(context, remote, taskId);
  if (
    identity === null ||
    !(await selected(context, remote, identity.localWorkspaceId))
  )
    return remoteNotFound();
  let local: AgentTaskEntity | undefined;
  let project: AgentProject | undefined;
  let localChats: AgentTask[];
  let metadata: RemoteReadMetadata;
  let handle: LiveReadHandle | null = null;
  if (noCache) {
    const refreshed = await refreshRemote(
      service,
      context,
      remote,
      { scope: 'workspace', localWorkspaceId: identity.localWorkspaceId },
      deadline,
    );
    if (!refreshed.ok) return refreshed;
    handle = refreshed.value;
    local = snapshotTaskEntities(handle).find(
      (task) =>
        task.kind === identity.kind &&
        task.localWorkspaceId === identity.localWorkspaceId &&
        task.localTaskId === identity.localTaskId,
    );
    project = snapshotProjects(handle).find(
      (project) => project.localWorkspaceId === identity.localWorkspaceId,
    );
    localChats = snapshotTasks(handle).filter((chat) =>
      connectedChatBelongsToTask(chat, identity),
    );
    metadata = remoteReadMetadata(handle);
    if (
      identity.kind === 'worktree' &&
      remote.capabilities.includes(
        REMOTE_CONTROL_CAPABILITY_WORKTREE_CHAT_SUMMARIES_SCOPE,
      )
    ) {
      const summaries = await refreshRemote(
        service,
        context,
        remote,
        { scope: 'worktree_chat_summaries' },
        deadline,
      );
      if (!summaries.ok) return summaries;
      const workspaceEntities = handle.snapshot.entities;
      localChats = snapshotTasks(summaries.value)
        .filter((chat) => connectedChatBelongsToTask(chat, identity))
        .map((chat) =>
          withRemoteControlAgentWatchers(chat, [
            ...workspaceEntities,
            ...summaries.value.snapshot.entities,
          ]),
        );
    }
  } else {
    const listed = await service.listTasks({
      sessionId: remote.sessionId,
      localWorkspaceId: identity.localWorkspaceId,
    });
    if (!listed.ok) return listed;
    local = listed.value.taskEntities?.find(
      (task) =>
        task.kind === identity.kind &&
        task.localWorkspaceId === identity.localWorkspaceId &&
        task.localTaskId === identity.localTaskId,
    );
    localChats = listed.value.tasks.filter((chat) =>
      connectedChatBelongsToTask(chat, identity),
    );
    metadata = remoteReadMetadata(listed.value);
    const workspace = await service.getProject({
      sessionId: remote.sessionId,
      localWorkspaceId: identity.localWorkspaceId,
    });
    if (!workspace.ok) return workspace;
    project = workspace.value.project ?? undefined;
  }
  if (local === undefined || project === undefined) return remoteNotFound();
  const task = await projectConnectedTaskSummary(
    context,
    remote,
    local,
    project,
    localChats,
    metadata,
  );
  if (task === null || task.taskId !== taskId) return remoteNotFound();
  const chats: ChatSummary[] = [];
  for (const localChat of localChats) {
    const chat = await projectConnectedChatSummary(
      context,
      remote,
      localChat,
      taskId,
      metadata,
    );
    if (chat !== null) chats.push(chat);
  }
  return {
    ok: true,
    value: {
      identity,
      local,
      project,
      task,
      chats,
      localChats,
      metadata,
      handle,
    },
  };
}

export async function loadConnectedChat(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  service: RemoteControlAgentReadService,
  taskId: string,
  chatId: string,
  noCache: boolean,
  deadline = new Date(Date.now() + 25_000),
): Promise<AgentReadResult<LoadedConnectedChat>> {
  const identity = await resolveConnectedChatIdentity(context, remote, chatId);
  const taskIdentity = await resolveConnectedTaskIdentity(
    context,
    remote,
    taskId,
  );
  if (
    identity === null ||
    taskIdentity === null ||
    identity.localWorkspaceId !== taskIdentity.localWorkspaceId
  )
    return remoteNotFound();
  if (
    taskIdentity.kind === 'worktree' &&
    (identity.kind !== 'worktree' ||
      identity.localWorktreeId !== taskIdentity.localTaskId)
  )
    return remoteNotFound();
  const loaded = await loadConnectedTask(
    context,
    remote,
    service,
    taskId,
    noCache,
    deadline,
  );
  if (!loaded.ok) return loaded;
  const base: ChatTaskBase = {
    identity,
    taskIdentity,
    project: loaded.value.project,
    task: loaded.value.task,
  };
  if (noCache) {
    return refreshConnectedChat(
      context,
      remote,
      service,
      base,
      chatId,
      deadline,
    );
  }
  let local =
    identity.kind === 'standalone'
      ? undefined
      : loaded.value.localChats.find((chat) =>
          isIdentifiedChat(chat, identity),
        );
  let metadata = loaded.value.metadata;
  if (local === undefined) {
    const read = await service.getTask({
      sessionId: remote.sessionId,
      localChatId: identity.localChatId,
      scope: chatScope(identity),
    });
    if (!read.ok) return read;
    local = read.value.task ?? undefined;
    metadata = remoteReadMetadata(read.value);
  } else if (local.statusInputs.pluginSelectionsUnread === true) {
    const read = await withinDeadline(
      service.getTask({
        sessionId: remote.sessionId,
        localChatId: identity.localChatId,
        scope: chatScope(identity),
      }),
      deadline.getTime(),
    );
    if (read.ok) {
      local = read.value.task ?? local;
      metadata = remoteReadMetadata(read.value);
    }
  }
  return finishConnectedChat(
    context,
    remote,
    base,
    chatId,
    local,
    metadata,
    loaded.value.handle,
  );
}

export type ChatTaskBase = Pick<
  LoadedConnectedChat,
  'identity' | 'taskIdentity' | 'project' | 'task'
>;

function isIdentifiedChat(
  chat: AgentTask,
  identity: ConnectedChatIdentity,
): boolean {
  return (
    chat.localChatId === identity.localChatId &&
    chatParentNamespace(chat) === chatParentNamespace(identity)
  );
}

export async function refreshConnectedChat(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  service: RemoteControlAgentReadService,
  base: ChatTaskBase,
  chatId: string,
  deadline: Date,
): Promise<AgentReadResult<LoadedConnectedChat>> {
  const refreshed = await refreshRemote(
    service,
    context,
    remote,
    chatRefreshTarget(base.identity),
    deadline,
  );
  if (!refreshed.ok) return refreshed;
  return finishConnectedChat(
    context,
    remote,
    base,
    chatId,
    snapshotTasks(refreshed.value).find((chat) =>
      isIdentifiedChat(chat, base.identity),
    ),
    remoteReadMetadata(refreshed.value),
    refreshed.value,
  );
}

async function finishConnectedChat(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  base: ChatTaskBase,
  chatId: string,
  local: AgentTask | undefined,
  metadata: RemoteReadMetadata,
  handle: LiveReadHandle | null,
): Promise<AgentReadResult<LoadedConnectedChat>> {
  if (
    local === undefined ||
    !connectedChatBelongsToTask(local, base.taskIdentity)
  )
    return remoteNotFound();
  const chat = await projectConnectedChatSummary(
    context,
    remote,
    local,
    base.task.taskId,
    metadata,
  );
  if (chat === null || chat.chatId !== chatId) return remoteNotFound();
  return {
    ok: true,
    value: {
      ...base,
      local,
      chat,
      queue: await projectConnectedQueue(context, remote, local),
      metadata,
      handle,
    },
  };
}
