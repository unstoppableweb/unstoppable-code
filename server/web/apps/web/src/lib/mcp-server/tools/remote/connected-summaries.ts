import {
  type ChatSettings,
  chatSettingsSchema,
  type ChatSummary,
  type Question,
  type QueueItem,
  queueItemSchema,
  type TaskSummary,
  taskSummarySchema,
  taskTurnStatusSchema,
  type TurnSummary,
} from '@canopy/protocol/portable-tasks';
import { parseChatWatcherFiredInfo } from '@canopy/protocol/remote-control/shell';
import { parseAgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type {
  AgentProject,
  AgentTask,
  AgentTaskEntity,
} from '@/lib/mcp-server/remotes/reads';
import type { ResolvedRemote } from '../../remotes/types';
import {
  mintRemoteEntityIds,
  remoteTaskEntityKind,
  workspaceTaskNamespace,
} from '../../remotes/entity-identities';
import { readRemoteTaskOrigin } from '../../remotes/task-origins';
import { queueItemOrigin, rollupTaskActivity } from '../../tasks-activity';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  boundQuestionForRead,
  truncateReadText,
} from '../hosts/read-result-budget';
import {
  connectedChatActivity,
  connectedTaskSetup,
  connectedTaskWorkflows,
  record,
} from './connected-activity';
import {
  bounded,
  chatChildNamespace,
  chatParentNamespace,
  iso,
  localTurnId,
  name,
  projectRemoteProjects,
  type RemoteReadMetadata,
} from './projection';

function string(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
export function connectedChatBelongsToTask(
  chat: AgentTask,
  task: Pick<AgentTaskEntity, 'kind' | 'localWorkspaceId' | 'localTaskId'>,
): boolean {
  return (
    chat.localWorkspaceId === task.localWorkspaceId &&
    (task.kind === 'worktree'
      ? chat.kind === 'worktree' && chat.localWorktreeId === task.localTaskId
      : chat.kind === 'standalone' &&
        (chat.localWorkEntryId ?? chat.localChatId) === task.localTaskId)
  );
}

async function question(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  chat: AgentTask,
): Promise<Question | null> {
  const value = chat.pendingQuestion;
  if (value === null) return null;
  const localId =
    string(value.requestId) ?? string(value.questionId) ?? string(value.id);
  const first = Array.isArray(value.questions) ? value.questions[0] : undefined;
  const content = record(first) ? first : value;
  const prompt = string(content.question) ?? string(content.prompt);
  if (localId === null || prompt === null) return null;
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: 'QUESTION',
    parentNamespace: chatChildNamespace(chat),
    localIds: [localId],
  });
  const questionId = ids.get(localId);
  if (questionId === undefined) return null;
  const options = (Array.isArray(content.options) ? content.options : [])
    .slice(0, 100)
    .flatMap((option, optionIndex) => {
      const label =
        typeof option === 'string'
          ? option
          : record(option)
            ? string(option.label)
            : null;
      return label === null
        ? []
        : [
            {
              optionIndex,
              label: truncateReadText(name(label, 'Option', 501), 500),
            },
          ];
    });
  return boundQuestionForRead({
    questionId,
    prompt: truncateReadText(prompt, 8000),
    options,
    allowOther: content.allowOther !== false,
    multiSelect: content.multiSelect === true,
  });
}

async function turn(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  chat: AgentTask,
): Promise<TurnSummary | null> {
  if (chat.lastTurn === null) return null;
  const localId = localTurnId(chat.lastTurn);
  if (localId === null) return null;
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: 'TURN',
    parentNamespace: chatChildNamespace(chat),
    localIds: [localId],
  });
  const turnId = ids.get(localId);
  if (turnId === undefined) return null;
  const value = chat.lastTurn;
  const rawStatus =
    value.status === 'completed'
      ? 'complete'
      : value.status === 'stopped' || value.status === 'canceled'
        ? 'cancelled'
        : value.status;
  const parsedStatus = taskTurnStatusSchema.safeParse(rawStatus);
  const activity = connectedChatActivity(chat, remote);
  const status = parsedStatus.success
    ? parsedStatus.data
    : activity.agent?.state === 'active'
      ? 'running'
      : activity.agent?.blockedOn === 'question'
        ? 'waiting_for_input'
        : activity.agent?.state === 'blocked'
          ? 'waiting_for_approval'
          : 'complete';
  const rawOutcome = value.outcome === 'completed' ? 'complete' : value.outcome;
  const outcome =
    rawOutcome === 'complete' ||
    rawOutcome === 'failed' ||
    rawOutcome === 'cancelled'
      ? rawOutcome
      : status === 'complete' || status === 'failed' || status === 'cancelled'
        ? status
        : null;
  return {
    turnId,
    status,
    startedAt: iso(value.startedAt),
    endedAt: iso(value.endedAt ?? value.completedAt),
    finalMessageSummary:
      typeof value.finalMessageSummary === 'string'
        ? bounded(value.finalMessageSummary, 2000)
        : null,
    outcome,
    environment: null,
  };
}

/** Use exactly the inventory identity lanes used by host_inventory_get. */
async function selectedItems(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  detail: Readonly<Record<string, unknown>>,
): Promise<string[]> {
  const lanes: {
    kind: string;
    entityKind: 'PLUGIN' | 'SKILL' | 'COLLECTION' | 'MCP_SERVER';
    localIds: string[];
  }[] = [
    {
      kind: 'plugin',
      entityKind: 'PLUGIN',
      localIds: (Array.isArray(detail.pluginRefs)
        ? detail.pluginRefs
        : []
      ).flatMap((ref) =>
        record(ref) &&
        string(ref.marketplaceId) !== null &&
        string(ref.pluginName) !== null
          ? [JSON.stringify([ref.marketplaceId, ref.pluginName])]
          : [],
      ),
    },
    {
      kind: 'skill',
      entityKind: 'SKILL',
      localIds: (Array.isArray(detail.skillRefs)
        ? detail.skillRefs
        : []
      ).flatMap((ref) =>
        record(ref) &&
        string(ref.sourceId) !== null &&
        string(ref.skillName) !== null
          ? [JSON.stringify([ref.sourceId, ref.skillName])]
          : [],
      ),
    },
    {
      kind: 'collection',
      entityKind: 'COLLECTION',
      localIds: (Array.isArray(detail.collectionIds)
        ? detail.collectionIds
        : []
      ).flatMap((id) =>
        typeof id === 'string' && id.length > 0 ? [JSON.stringify([id])] : [],
      ),
    },
    {
      kind: 'mcp_server',
      entityKind: 'MCP_SERVER',
      localIds: (Array.isArray(detail.mcpServerRefs)
        ? detail.mcpServerRefs
        : []
      ).flatMap((ref) =>
        record(ref) &&
        string(ref.serverId) !== null &&
        string(ref.configId) !== null
          ? [JSON.stringify([ref.serverId, ref.configId])]
          : [],
      ),
    },
  ];
  const items: string[] = [];
  for (const lane of lanes) {
    const ids = await mintRemoteEntityIds(context, remote, {
      entityKind: lane.entityKind,
      parentNamespace: JSON.stringify(['inventory', lane.kind]),
      localIds: lane.localIds,
    });
    for (const localId of lane.localIds) {
      const id = ids.get(localId);
      if (id !== undefined) items.push(id);
    }
  }
  return [...new Set(items)].slice(0, 100);
}

export async function projectConnectedChatSummary(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  chat: AgentTask,
  taskId: string,
  metadata: RemoteReadMetadata,
): Promise<ChatSummary | null> {
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: 'TASK',
    parentNamespace: chatParentNamespace(chat),
    localIds: [chat.localChatId],
  });
  const chatId = ids.get(chat.localChatId);
  if (chatId === undefined) return null;
  const facts = chat.statusInputs;
  const settings: Record<string, unknown> = {};
  const source = record(facts.settings) ? facts.settings : facts;
  const settingKeys = [
    'model',
    'auto',
    'providerType',
    'thinkingLevel',
    'speed',
    'planMode',
    'plugins',
  ] satisfies readonly (keyof ChatSettings)[];
  for (const key of settingKeys) {
    const field = chatSettingsSchema.shape[key];
    const parsed = field.safeParse(source[key]);
    if (parsed.success && parsed.data !== undefined)
      settings[key] = parsed.data;
  }
  if (source.modelSelectionMode === 'auto') settings.auto = true;
  if (record(facts.pluginSelectionsDetail))
    settings.plugins = await selectedItems(
      context,
      remote,
      facts.pluginSelectionsDetail,
    );
  const steering = record(facts.steeringCapabilities)
    ? facts.steeringCapabilities
    : {};
  return {
    host: remote.hostCode,
    taskId,
    chatId,
    title: name(chat.title, 'Untitled chat', 256),
    activity: connectedChatActivity(chat, remote),
    pendingQuestion: await question(context, remote, chat),
    lastTurn: await turn(context, remote, chat),
    lifecycle:
      facts.archived === true || facts.lifecycle === 'archived'
        ? 'archived'
        : 'active',
    origin: await readRemoteTaskOrigin(context, remote, chatId),
    settings: chatSettingsSchema.parse(settings),
    steering: {
      steer: steering.steer === true,
      interrupt: steering.interrupt === true,
    },
    source: metadata.source,
    observedAt:
      metadata.source === 'live' ? metadata.observedAt : chat.observedAt,
  };
}

export async function projectConnectedQueue(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  chat: AgentTask,
): Promise<QueueItem[]> {
  const rows = Array.isArray(chat.statusInputs.queuedMessages)
    ? chat.statusInputs.queuedMessages.filter(record)
    : [];
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: 'MESSAGE',
    parentNamespace: chatChildNamespace(chat),
    localIds: rows.flatMap((row) =>
      typeof row.id === 'string' ? [row.id] : [],
    ),
  });
  return rows.slice(0, 100).flatMap((row) => {
    const queuedMessageId =
      typeof row.id === 'string' ? ids.get(row.id) : undefined;
    const enqueuedAt =
      typeof row.enqueuedAtMs === 'number' &&
      Number.isFinite(new Date(row.enqueuedAtMs).getTime())
        ? new Date(row.enqueuedAtMs).toISOString()
        : iso(row.enqueuedAt);
    if (queuedMessageId === undefined || enqueuedAt === null) return [];
    const agentSent = parseAgentSentInfo(row.agentSent);
    const watcherFired = parseChatWatcherFiredInfo(row.watcherFired);
    const promptSource =
      row.promptSource === 'automated' || row.promptSource === 'human'
        ? row.promptSource
        : undefined;
    const waitingReason =
      row.waitingReason === 'turn' ||
      row.waitingReason === 'setup' ||
      row.waitingReason === 'steer_unavailable' ||
      row.waitingReason === 'background_work' ||
      row.waitingReason === 'settings_change'
        ? row.waitingReason
        : undefined;
    const delivery = Array.isArray(chat.statusInputs.inputDelivery)
      ? chat.statusInputs.inputDelivery.find(
          (view) => record(view) && view.id === row.id,
        )
      : undefined;
    const deliveryState = record(delivery) ? delivery.state : undefined;
    const parsed = queueItemSchema.safeParse({
      queuedMessageId,
      preview: truncateReadText(
        name(typeof row.text === 'string' ? row.text : '', '', 2001),
        2000,
      ),
      state:
        row.editLocked === true ||
        row.state === 'editing' ||
        deliveryState === 'editing'
          ? 'editing'
          : row.state === 'steering' ||
              row.steering === true ||
              deliveryState === 'sending' ||
              deliveryState === 'pending'
            ? 'steering'
            : 'queued',
      origin: queueItemOrigin(
        {
          ...(agentSent === null || agentSent === undefined
            ? {}
            : { agentSent }),
          ...(watcherFired === undefined ? {} : { watcherFired }),
          ...(promptSource === undefined ? {} : { promptSource }),
        },
        context.connection.externalId,
      ),
      canSteer: row.canSteer === true,
      ...(waitingReason === undefined ? {} : { waitingReason }),
      enqueuedAt,
    });
    return parsed.success ? [parsed.data] : [];
  });
}

export async function projectConnectedTaskSummary(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  local: AgentTaskEntity,
  project: AgentProject,
  localChats: readonly AgentTask[],
  metadata: RemoteReadMetadata,
): Promise<TaskSummary | null> {
  const projected = await projectConnectedTaskWithChats(
    context,
    remote,
    local,
    project,
    localChats,
    metadata,
  );
  return projected?.task ?? null;
}

/** A connected task summary and the chat summaries it rolls up. */
export async function projectConnectedTaskWithChats(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  local: AgentTaskEntity,
  project: AgentProject,
  localChats: readonly AgentTask[],
  metadata: RemoteReadMetadata,
): Promise<{ task: TaskSummary; chats: ChatSummary[] } | null> {
  const [projectSummary] = await projectRemoteProjects(
    context,
    remote,
    [project],
    metadata,
  );
  if (
    projectSummary === undefined ||
    local.localWorkspaceId !== project.localWorkspaceId
  )
    return null;
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: remoteTaskEntityKind(local.kind),
    parentNamespace: workspaceTaskNamespace(local.localWorkspaceId),
    localIds: [local.localTaskId],
  });
  const taskId = ids.get(local.localTaskId);
  if (taskId === undefined) return null;
  const chats: ChatSummary[] = [];
  for (const chat of localChats.filter((chat) =>
    connectedChatBelongsToTask(chat, local),
  )) {
    const projected = await projectConnectedChatSummary(
      context,
      remote,
      chat,
      taskId,
      metadata,
    );
    if (projected !== null) chats.push(projected);
  }
  const facts = local.sourcePayload;
  const setup = connectedTaskSetup(local);
  const group = taskSummarySchema.shape.group.safeParse(facts.group);
  const branch = string(facts.branch) ?? string(facts.branchName);
  const baseBranch =
    string(facts.trackedBaseBranch) ?? string(facts.baseBranch);
  const createdAt =
    iso(
      local.kind === 'work_entry'
        ? (facts.workEntryCreatedAt ?? facts.createdAt)
        : facts.createdAt,
    ) ??
    local.observedAt ??
    context.now.toISOString();
  const task: TaskSummary = {
    host: remote.hostCode,
    taskId,
    projectId: projectSummary.projectId,
    organizationId: projectSummary.organizationId,
    kind: local.kind,
    title: name(local.title, 'Untitled task', 256),
    ...(local.kind === 'worktree' && branch !== null && branch.length <= 255
      ? { branch }
      : {}),
    ...(local.kind === 'worktree' &&
    baseBranch !== null &&
    baseBranch.length <= 255
      ? { baseBranch }
      : {}),
    group: group.success ? group.data : null,
    hidden: local.kind === 'worktree' && facts.hidden === true,
    setup,
    lifecycle:
      facts.lifecycle === 'deleted' || facts.status === 'deleted'
        ? 'deleted'
        : facts.archived === true ||
            facts.lifecycle === 'archived' ||
            facts.status === 'archived'
          ? 'archived'
          : 'active',
    activity: rollupTaskActivity(
      chats.map((chat) => chat.activity),
      connectedTaskWorkflows(local),
      setup,
    ),
    chats: {
      total: chats.length,
      active: chats.filter((chat) => chat.activity.status === 'active').length,
      blocked: chats.filter((chat) => chat.activity.status === 'blocked')
        .length,
    },
    createdAt,
    lastActivityAt:
      [
        facts.lastActivityAt,
        facts.workEntryLastTouchedAt,
        facts.workEntryLastMessageAt,
      ]
        .flatMap((value) => {
          const timestamp = iso(value);
          return timestamp === null ? [] : [timestamp];
        })
        .sort((left, right) => Date.parse(right) - Date.parse(left))[0] ?? null,
    links: { taskUrl: null },
    source: metadata.source,
    observedAt:
      metadata.source === 'live' ? metadata.observedAt : local.observedAt,
  };
  return { task, chats };
}
