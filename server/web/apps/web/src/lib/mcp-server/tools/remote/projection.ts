import { z } from 'zod';
import { chatDisplayLabel } from '@canopy/protocol';
import type {
  ProjectSummary,
  TaskChatMessage,
} from '@canopy/protocol/portable-tasks';
import {
  worktreeLocalIdFromParent,
  type RemoteControlChatMessage,
} from '@canopy/protocol/remote-control/shell';
import { parseExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  projectRemoteControlAgentTask,
  projectRemoteControlAgentTaskEntities,
  withRemoteControlAgentWatchers,
  type AgentMessage,
  type AgentProject,
  type AgentReadResult,
  type AgentTask,
  type AgentTaskEntity,
  type LiveReadHandle,
  type LiveReadInput,
  type RemoteControlAgentReadService,
  type ReadSource,
  type TaskScope,
} from '@/lib/mcp-server/remotes/reads';
import { projectKind } from '@/lib/mcp-server/remotes/reads/project-kind';
import { remoteControlToolCalls } from '@/lib/mcp-server/remotes/reads/tool-calls';
import {
  assignMessageTurns,
  startsTurn,
  withLatestUserTurn,
} from '@/lib/mcp-server/remotes/reads/turns';
import {
  foldWorkEntryState,
  workEntryChatKey,
} from '@/lib/mcp-server/remotes/reads/work-entry';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import { resolveOrganizationTarget } from '../../organization-target';
import {
  mintRemoteEntityIds,
  resolveRemoteEntity,
  resolveRemoteTaskEntityIdentity,
  type RemoteTaskEntityIdentity,
} from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';

export type RemoteReadMetadata = {
  source: 'cached' | 'live';
  observationKind: 'server_held' | 'desktop_rebuilt';
  observedAt: string | null;
  repliedAt: string | null;
};

// Matches the registry's unknown-host answer so a hidden item and a missing host look alike.
export function remoteNotFound(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('not_found', 'The requested item could not be found.'),
  };
}

export function remoteReadMetadata(
  read: ReadSource | LiveReadHandle,
): RemoteReadMetadata {
  const repliedAt =
    'repliedAt' in read && typeof read.repliedAt === 'string'
      ? read.repliedAt
      : null;
  if (!read.fromCache && (read.observedAt === null || repliedAt === null)) {
    throw new Error('A correlated handle is required for live read metadata.');
  }
  return read.fromCache
    ? {
        source: 'cached',
        observationKind: 'server_held',
        observedAt: read.observedAt,
        repliedAt: null,
      }
    : {
        source: 'live',
        observationKind: 'desktop_rebuilt',
        observedAt: read.observedAt,
        repliedAt,
      };
}

export function refreshRemote(
  service: RemoteControlAgentReadService,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  target: Omit<
    LiveReadInput,
    'sessionId' | 'agentConnectionId' | 'liveReadsPerMinute' | 'deadline'
  >,
  deadline = new Date(Date.now() + 25_000),
): Promise<AgentReadResult<LiveReadHandle>> {
  return service.refresh({
    ...target,
    sessionId: remote.sessionId,
    agentConnectionId: context.connection.externalId,
    deadline,
    ...(context.policy.limits?.liveReadsPerMinute === undefined
      ? {}
      : {
          liveReadsPerMinute: context.policy.limits.liveReadsPerMinute,
        }),
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function string(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
export function iso(value: unknown): string | null {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
    return null;
  return new Date(value).toISOString();
}
export function bounded(value: string, max: number): string {
  let result = '';
  for (const character of value) {
    if (result.length + character.length > max) break;
    result += character;
  }
  return result;
}
/** Strips control characters, trims and bounds display text. */
export function name(value: string, fallback: string, max: number): string {
  return (
    bounded(value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, '').trim(), max) ||
    fallback
  );
}

/** Decode only portable read facts from the immutable, command-correlated handle. */
export function snapshotProjects(handle: LiveReadHandle): AgentProject[] {
  return handle.snapshot.entities.flatMap((entity) => {
    if (entity.entityType !== 'workspace') return [];
    const payload = record(entity.payload) ? entity.payload : {};
    const owner = record(payload.owner) ? payload.owner : {};
    return [
      {
        localWorkspaceId: entity.localId,
        name: string(payload.name) ?? 'Untitled project',
        kind: projectKind(payload.type),
        status: string(payload.status),
        ownerOrganizationId:
          owner.type === 'organization' ? string(owner.organizationId) : null,
        observedAt: handle.observedAt,
      },
    ];
  });
}

function standaloneWorkEntryKey(
  entity: LiveReadHandle['snapshot']['entities'][number],
  handle: LiveReadHandle,
): string | null {
  if (entity.entityType !== 'standalone_chat' || !record(entity.payload))
    return null;
  const payload = entity.payload;
  return workEntryChatKey(
    string(payload.projectLocalId) ??
      string(entity.parentLocalId) ??
      string(handle.snapshot.target?.projectLocalId),
    string(payload.workEntryId),
    entity.localId,
  );
}

/** Task containers are projected independently from their chat rows. */
export function snapshotTaskEntities(
  handle: LiveReadHandle,
): AgentTaskEntity[] {
  return projectRemoteControlAgentTaskEntities(handle.snapshot.entities);
}

export function snapshotTasks(handle: LiveReadHandle): AgentTask[] {
  const tasks = new Map<string, AgentTask>();
  const standaloneWorkEntries = new Set(
    handle.snapshot.entities.flatMap((entity) => {
      const key = standaloneWorkEntryKey(entity, handle);
      return key === null ? [] : [key];
    }),
  );
  // A standalone chat's work-entry summary is the same task, not a second one.
  const workEntrySummaries = new Map<string, Record<string, unknown>>();
  const sources: {
    entity: LiveReadHandle['snapshot']['entities'][number];
    payload: Record<string, unknown>;
    localWorkspaceId: string | null;
    localWorktreeId: string | null;
  }[] = [];
  for (const entity of handle.snapshot.entities) {
    if (!record(entity.payload)) continue;
    const payload = entity.payload;
    const standalone = entity.entityType === 'standalone_chat';
    if (!standalone && entity.entityType !== 'chat_summary') continue;
    if (
      !standalone &&
      payload.scope !== undefined &&
      payload.scope !== 'worktree'
    )
      continue;
    const localWorkspaceId = standalone
      ? (string(payload.projectLocalId) ??
        string(entity.parentLocalId) ??
        string(handle.snapshot.target?.projectLocalId))
      : (string(payload.workspaceLocalId) ??
        string(handle.snapshot.target?.workspaceLocalId));
    const localWorktreeId = standalone
      ? null
      : (string(payload.worktreeLocalId) ??
        worktreeLocalIdFromParent(
          entity.parentLocalId,
          localWorkspaceId ?? undefined,
        ) ??
        string(handle.snapshot.target?.worktreeLocalId));
    const workEntryKey = standalone
      ? null
      : workEntryChatKey(
          localWorkspaceId,
          localWorktreeId,
          string(payload.chatId) ?? entity.localId,
        );
    if (workEntryKey !== null && standaloneWorkEntries.has(workEntryKey)) {
      workEntrySummaries.set(workEntryKey, payload);
      continue;
    }
    sources.push({ entity, payload, localWorkspaceId, localWorktreeId });
  }
  for (const {
    entity,
    payload,
    localWorkspaceId,
    localWorktreeId,
  } of sources) {
    const standalone = entity.entityType === 'standalone_chat';
    const workEntryKey = standaloneWorkEntryKey(entity, handle);
    const workEntrySummary =
      workEntryKey === null ? undefined : workEntrySummaries.get(workEntryKey);
    const task = projectRemoteControlAgentTask({
      localChatId: standalone
        ? entity.localId
        : (string(payload.chatId) ?? entity.localId),
      localWorkspaceId,
      localWorktreeId,
      localWorkEntryId: standalone ? string(payload.workEntryId) : null,
      localBranch: standalone
        ? null
        : snapshotWorktreeBranch(handle, localWorkspaceId, localWorktreeId),
      kind: standalone ? 'standalone' : 'worktree',
      title: chatDisplayLabel({
        customTitle: string(payload.customTitle) ?? undefined,
        title: string(payload.title) ?? undefined,
        description: string(payload.description) ?? undefined,
        fallback: 'Untitled task',
      }),
      sourcePayload: workEntrySummary
        ? foldWorkEntryState(payload, workEntrySummary)
        : payload,
    });
    task.observedAt = handle.observedAt;
    tasks.set(
      JSON.stringify([chatParentNamespace(task), task.localChatId]),
      withFinalMessageSummary(
        handle,
        withLatestUserTurn(
          withRemoteControlAgentWatchers(task, handle.snapshot.entities),
          latestSnapshotUserMessage(handle, task),
        ),
      ),
    );
  }
  return [...tasks.values()];
}

/**
 * Fills worktree task branches from other live snapshots. Chat snapshots
 * carry no worktree entities; overview, workspace and worktree ones do.
 */
export function withSnapshotBranches(
  tasks: readonly AgentTask[],
  handles: readonly LiveReadHandle[],
): AgentTask[] {
  return tasks.map((task) => {
    if (task.kind !== 'worktree' || task.localBranch) return task;
    for (const handle of handles) {
      const branch = snapshotWorktreeBranch(
        handle,
        task.localWorkspaceId,
        task.localWorktreeId,
      );
      if (branch !== null) return { ...task, localBranch: branch };
    }
    return task;
  });
}

/** The branch the snapshot's worktree entity reports for a worktree task. */
function snapshotWorktreeBranch(
  handle: LiveReadHandle,
  localWorkspaceId: string | null,
  localWorktreeId: string | null,
): string | null {
  if (localWorkspaceId === null || localWorktreeId === null) return null;
  const worktree = handle.snapshot.entities.find(
    (entity) =>
      entity.entityType === 'worktree' &&
      entity.localId === localWorktreeId &&
      record(entity.payload) &&
      (string(entity.payload.workspaceLocalId) ?? entity.parentLocalId) ===
        localWorkspaceId,
  );
  const payload =
    worktree !== undefined && record(worktree.payload) ? worktree.payload : {};
  return string(payload.branch) ?? string(payload.branchName);
}

/**
 * The user message that names a task's turn: the one its turn state already
 * names, else the newest turn-opening user message the snapshot carries.
 */
function latestSnapshotUserMessage(
  handle: LiveReadHandle,
  task: AgentTask,
): { messageId: string; startedAt: string | null } | undefined {
  const named =
    task.lastTurn === null ? null : string(task.lastTurn.userMessageId);
  let latest: RemoteControlChatMessage | undefined;
  for (const message of handle.snapshot.chatMessages ?? []) {
    if (message.chatId !== task.localChatId || message.role !== 'user')
      continue;
    if (message.messageId === named) {
      latest = message;
      break;
    }
    if (!startsTurn(message)) continue;
    if (latest === undefined || message.createdAtMs >= latest.createdAtMs)
      latest = message;
  }
  return latest === undefined
    ? undefined
    : {
        messageId: latest.messageId,
        startedAt: Number.isFinite(latest.createdAtMs)
          ? new Date(latest.createdAtMs).toISOString()
          : null,
      };
}

/** An ended turn's last agent text, taken from the snapshot's messages. */
function withFinalMessageSummary(
  handle: LiveReadHandle,
  task: AgentTask,
): AgentTask {
  const turn = task.lastTurn;
  const userMessageId = turn === null ? null : string(turn.userMessageId);
  if (turn === null || userMessageId === null || string(turn.outcome) === null)
    return task;
  const messages = (handle.snapshot.chatMessages ?? []).filter(
    (message) => message.chatId === task.localChatId,
  );
  const start = messages.findIndex(
    (message) => message.messageId === userMessageId,
  );
  // A bounded snapshot can trim the opening message; the window then belongs
  // to the ended turn only when no turn starts inside it.
  if (start < 0 && messages.some(startsTurn)) return task;
  const next = messages.findIndex(
    (message, index) => index > start && startsTurn(message),
  );
  const reply = messages
    .slice(start + 1, next < 0 ? undefined : next)
    .findLast(
      (message) => message.role === 'assistant' && message.text.trim() !== '',
    );
  return reply === undefined
    ? task
    : { ...task, lastTurn: { ...turn, finalMessageSummary: reply.text } };
}

export function snapshotMessages(
  handle: LiveReadHandle,
  localChatId: string,
): AgentMessage[] {
  const messages = (handle.snapshot.chatMessages ?? []).filter(
    (message) => message.chatId === localChatId,
  );
  const toolCalls = remoteControlToolCalls(messages);
  const turns = assignMessageTurns(messages, null);
  return messages.map((message, index) => {
    const agentSent =
      message.role === 'user'
        ? parseExternalAgentSender(message.agentSent)
        : null;
    return {
      localMessageId: message.messageId,
      turnId: turns[index] ?? null,
      role: message.role,
      text: message.text,
      createdAt: Number.isFinite(message.createdAtMs)
        ? new Date(message.createdAtMs).toISOString()
        : null,
      toolCalls: toolCalls[index] ?? [],
      ...(agentSent === null ? {} : { agentSent }),
    };
  });
}

export const PROJECT_NAMESPACE = 'projects';
export function validRemoteNamespace(value: string): boolean {
  return value.length <= 4096 && Array.from(value).length <= 2048;
}
/** The old task tuple remains the stable parent identity for a chat. */
export function chatParentNamespace(
  task: Pick<AgentTask, 'kind' | 'localWorkspaceId' | 'localWorktreeId'>,
): string {
  return JSON.stringify([
    task.kind,
    task.localWorkspaceId,
    task.localWorktreeId,
  ]);
}
export function chatChildNamespace(
  task: Pick<
    AgentTask,
    'kind' | 'localWorkspaceId' | 'localWorktreeId' | 'localChatId'
  >,
): string {
  return JSON.stringify([
    task.kind,
    task.localWorkspaceId,
    task.localWorktreeId,
    task.localChatId,
  ]);
}
const chatParentSchema = z.tuple([
  z.enum(['worktree', 'standalone']),
  z.string().min(1).nullable(),
  z.string().min(1).nullable(),
]);
/** The scope fields a read needs to tell repeated host-local chat ids apart. */
export function chatScope(task: TaskScope): TaskScope {
  return {
    kind: task.kind,
    localWorkspaceId: task.localWorkspaceId,
    localWorktreeId: task.localWorktreeId,
  };
}
export type ConnectedChatIdentity = {
  localChatId: string;
  kind: AgentTask['kind'];
  localWorkspaceId: string;
  localWorktreeId: string | null;
};
export type ConnectedTaskIdentity = RemoteTaskEntityIdentity;

export async function resolveProjectIdentity(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  projectId: string,
): Promise<string | null> {
  const identity = await resolveRemoteEntity(context, remote, {
    entityKind: 'PROJECT',
    externalId: projectId,
  });
  return identity?.parentNamespace === PROJECT_NAMESPACE
    ? identity.localId
    : null;
}
export async function resolveConnectedChatIdentity(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  chatId: string,
): Promise<ConnectedChatIdentity | null> {
  const identity = await resolveRemoteEntity(context, remote, {
    entityKind: 'TASK',
    externalId: chatId,
  });
  if (identity === null || !validRemoteNamespace(identity.parentNamespace))
    return null;
  let value: unknown;
  try {
    value = JSON.parse(identity.parentNamespace);
  } catch {
    return null;
  }
  const parsed = chatParentSchema.safeParse(value);
  if (
    !parsed.success ||
    JSON.stringify(parsed.data) !== identity.parentNamespace
  )
    return null;
  const [kind, localWorkspaceId, localWorktreeId] = parsed.data;
  if (
    localWorkspaceId === null ||
    (kind === 'worktree' && localWorktreeId === null) ||
    (kind === 'standalone' && localWorktreeId !== null)
  )
    return null;
  return {
    kind,
    localWorkspaceId,
    localWorktreeId,
    localChatId: identity.localId,
  };
}

export async function resolveConnectedTaskIdentity(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  taskId: string,
): Promise<ConnectedTaskIdentity | null> {
  return resolveRemoteTaskEntityIdentity(context, remote, taskId);
}

export function selectedRemoteProjectIds(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): ReadonlySet<string> | null {
  if (context.policy.projects.mode === 'all') return null;
  return new Set(
    context.policy.projects.targets
      .filter((target) => target.host === remote.remoteId)
      .map((target) => target.projectId),
  );
}

export async function projectRemoteProjects(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  projects: readonly AgentProject[],
  metadata: RemoteReadMetadata,
): Promise<ProjectSummary[]> {
  const ids = await mintRemoteEntityIds(context, remote, {
    entityKind: 'PROJECT',
    parentNamespace: PROJECT_NAMESPACE,
    localIds: projects.map((project) => project.localWorkspaceId),
  });
  const selected = selectedRemoteProjectIds(context, remote);
  const visible: ProjectSummary[] = [];
  for (const project of projects) {
    const projectId = ids.get(project.localWorkspaceId);
    if (
      projectId === undefined ||
      (selected !== null && !selected.has(projectId))
    )
      continue;
    let organizationId: string | null = null;
    if (
      project.ownerOrganizationId !== null &&
      isCanonicalUuid(project.ownerOrganizationId)
    ) {
      const organization = await resolveOrganizationTarget(
        context,
        project.ownerOrganizationId,
        { access: 'read', minRole: null },
      );
      if (!organization.ok) continue;
      organizationId = organization.organization.externalId;
    }
    visible.push({
      projectId,
      remoteId: remote.remoteId,
      organizationId,
      name: name(project.name, 'Untitled project', 160),
      // The desktop publishes only projects that exist and has no project
      // archive, so a listed project without a reported status is active.
      status:
        project.status === 'archived'
          ? 'archived'
          : project.status === null || project.status === 'active'
            ? 'active'
            : null,
      kind: project.kind ?? null,
      observedAt: project.observedAt,
      source: metadata.source,
    });
  }
  return visible;
}

export {
  loadConnectedTask,
  loadConnectedChat,
  chatRefreshTarget,
  type LoadedConnectedTask,
  type LoadedConnectedChat,
} from './connected-loaders';
export {
  projectConnectedTaskWithChats,
  projectConnectedChatSummary,
  projectConnectedQueue,
  connectedChatBelongsToTask,
} from './connected-summaries';

/** A host turn is named by the user message that opened it. */
export function localTurnId(
  turn: Readonly<Record<string, unknown>>,
): string | null {
  return (
    string(turn.userMessageId) ??
    string(turn.turnId) ??
    string(turn.id) ??
    string(turn.sourceKey)
  );
}

/** Every message and source turn is mapped within its task, never fabricated. */
export async function projectRemoteMessages(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  task: AgentTask,
  messages: readonly AgentMessage[],
): Promise<TaskChatMessage[]> {
  const namespace = chatChildNamespace(task);
  if (!validRemoteNamespace(namespace)) return [];
  const messageIds = await mintRemoteEntityIds(context, remote, {
    entityKind: 'MESSAGE',
    parentNamespace: namespace,
    localIds: messages.map((message) => message.localMessageId),
  });
  const turnIds = await mintRemoteEntityIds(context, remote, {
    entityKind: 'TURN',
    parentNamespace: namespace,
    localIds: messages.flatMap((message) =>
      message.turnId === null ? [] : [message.turnId],
    ),
  });
  const result: TaskChatMessage[] = [];
  for (const message of messages) {
    // Codex persists each tool execution as a system row, so system rows
    // contribute their tool calls but never their text.
    const system = message.role === 'system';
    if (
      message.role !== 'user' &&
      message.role !== 'assistant' &&
      message.role !== 'agent' &&
      !system
    )
      continue;
    const messageId = messageIds.get(message.localMessageId);
    if (messageId === undefined) continue;
    const provenance =
      message.role === 'user' && 'agentSent' in message
        ? parseExternalAgentSender(message.agentSent)
        : null;
    // An agent message with no text (thinking, or only tool calls) adds
    // nothing; its tool calls still follow.
    if (!system && (message.role === 'user' || message.text.trim() !== '')) {
      result.push({
        kind: 'message',
        messageId,
        turnId:
          message.turnId === null
            ? null
            : (turnIds.get(message.turnId) ?? null),
        role: message.role === 'user' ? 'user' : 'agent',
        text: bounded(message.text, 20000),
        createdAt: iso(message.createdAt),
        toolCall: null,
        truncated: message.text.length > 20000,
        provenance,
      });
    }
    const toolNamespace = JSON.stringify([
      namespace,
      'message',
      message.localMessageId,
    ]);
    if (!validRemoteNamespace(toolNamespace)) continue;
    const calls = message.toolCalls.flatMap((call, index) => {
      const toolName = string(call.name) ?? string(call.toolName);
      if (toolName === null) return [];
      return [
        {
          call,
          toolName,
          localId:
            string(call.toolUseId) ??
            string(call.id) ??
            string(call.toolCallId) ??
            `part:${index}`,
        },
      ];
    });
    const callIds = await mintRemoteEntityIds(context, remote, {
      entityKind: 'MESSAGE',
      parentNamespace: toolNamespace,
      localIds: calls.map((call) => call.localId),
    });
    for (const { call, toolName, localId } of calls) {
      const callId = callIds.get(localId);
      if (callId === undefined) continue;
      result.push({
        kind: 'tool_call',
        messageId: callId,
        turnId:
          message.turnId === null
            ? null
            : (turnIds.get(message.turnId) ?? null),
        role: 'agent',
        text: '',
        createdAt: iso(message.createdAt),
        toolCall: {
          name: name(toolName, 'tool', 128),
          status:
            call.status === 'failed' || call.status === 'error'
              ? 'failed'
              : call.status === 'complete' || call.status === 'completed'
                ? 'complete'
                : 'running',
          // Source arguments/results may contain credentials; no safe summary is supplied.
          argumentsSummary: null,
          resultSummary: null,
        },
        truncated: false,
        provenance: null,
      });
    }
  }
  return result;
}
